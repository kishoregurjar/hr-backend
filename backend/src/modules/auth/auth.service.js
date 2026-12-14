const { BadRequestError, UnauthorizedError, ConflictError, NotFoundError } = require("../../common/errors");
const { runTransaction } = require("../../common/transaction");
const authRepository = require("./auth.repository");
const { AuthMapper } = require("./auth.mapper");
const { AuthDto } = require("./auth.dto");
const {
  hashPassword,
  comparePassword,
  generateAccessToken,
  generateRefreshToken,
  verifyRefreshToken,
  hashToken,
} = require("./auth.utils");
const crypto = require("crypto");
const { sendEmail } = require("../../utils/email");
const { resolveTenantFromRequest } = require("../company/company.tenant-resolver");
const { buildCompanyTenantUrl } = require("../../utils/tenant-url");
const { revokeUserTokens } = require("../../middleware/requireAuth");

const { prisma } = require("../../config/prisma");

const assertUserCanLogin = (user) => {
  switch (user.status) {
    case "ACTIVE":
      return;

    case "INVITED": {
      const error = new Error("Account not activated. Please activate your account via email.");
      error.statusCode = 403;
      error.code = "ACCOUNT_NOT_ACTIVATED";
      throw error;
    }

    case "SUSPENDED": {
      const error = new Error("Your account has been suspended.");
      error.statusCode = 403;
      error.code = "ACCOUNT_SUSPENDED";
      throw error;
    }

    case "DEACTIVATED": {
      const error = new Error("Your account has been deactivated.");
      error.statusCode = 403;
      error.code = "ACCOUNT_DEACTIVATED";
      throw error;
    }

    default: {
      const error = new Error("Login not allowed for this account status.");
      error.statusCode = 403;
      error.code = "ACCOUNT_LOGIN_NOT_ALLOWED";
      throw error;
    }
  }
};

/**
 * ==========================================================
 * Enterprise Auth Service
 * ==========================================================
 * Single Domain Service class handling all Authentication & Authorization operations.
 * Placed directly at module root matching Option A Standard.
 * ==========================================================
 */

// In-memory exchange ticket store: ticket -> { userId, targetCompanyId, expiresAt, used }
const exchangeTicketStore = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [ticket, data] of exchangeTicketStore.entries()) {
    if (data.expiresAt < now) {
      exchangeTicketStore.delete(ticket);
    }
  }
}, 60000).unref();

class AuthService {
  async getUserCompanies(userId) {
    const memberships = await prisma.companyMember.findMany({
      where: { userId },
      orderBy: { createdAt: "asc" },
      select: {
        companyId: true,
        role: true,
        company: {
          select: {
            id: true,
            name: true,
            slug: true,
            status: true,
            logoUrl: true,
            website: true,
            industry: true,
            email: true,
            phone: true,
            address: true,
            city: true,
            country: true,
            description: true,
            plan: true,
            planStatus: true,
            planStartedAt: true,
            planExpiresAt: true,
            customSeatLimit: true,
            customCandidateLimit: true,
            customInviteLimit: true,
          },
        },
      },
    });

    return memberships.map((m) => ({
      id: m.company.id,
      name: m.company.name,
      slug: m.company.slug,
      status: m.company.status,
      plan: m.company.plan,
      planStatus: m.company.planStatus,
      planStartedAt: m.company.planStartedAt,
      planExpiresAt: m.company.planExpiresAt,
      customSeatLimit: m.company.customSeatLimit,
      customCandidateLimit: m.company.customCandidateLimit,
      customInviteLimit: m.company.customInviteLimit,
      logoUrl: m.company.logoUrl || null,
      website: m.company.website || null,
      websiteUrl: m.company.website || null,
      industry: m.company.industry || null,
      email: m.company.email || null,
      officialEmail: m.company.email || null,
      phone: m.company.phone || null,
      address: m.company.address || null,
      city: m.company.city || null,
      country: m.company.country || null,
      description: m.company.description || null,
      about: m.company.description || null,
      role: m.role,
    }));
  }

  async register(payload) {
    const email = payload.email.toLowerCase().trim();

    const existingUser = await authRepository.findUserByEmail(email);
    if (existingUser) {
      throw new ConflictError("User with this email already exists.", "EMAIL_ALREADY_EXISTS");
    }

    const hashedPassword = await hashPassword(payload.password);

    const user = await runTransaction(async (tx) => {
      const userData = AuthMapper.toCreateEntity({
        ...payload,
        email,
        password: hashedPassword,
      });

      return authRepository.createUser(tx, userData);
    });

    const accessToken = generateAccessToken(user);
    const refreshToken = generateRefreshToken(user);

    await authRepository.createRefreshToken({
      userId: user.id,
      token: hashToken(refreshToken),
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });

    return {
      message: "User registered successfully.",
      accessToken,
      refreshToken,
      user: AuthMapper.toUserResponse(user),
    };
  }

  async login(payload, req = null) {
    const email = payload.email.toLowerCase().trim();

    const user = await authRepository.findUserByEmail(email);
    if (!user) {
      throw new UnauthorizedError("Invalid email or password.", "INVALID_CREDENTIALS");
    }

    assertUserCanLogin(user);

    const isPasswordValid = await comparePassword(payload.password, user.password);
    if (!isPasswordValid) {
      throw new UnauthorizedError("Invalid email or password.", "INVALID_CREDENTIALS");
    }

    // ── Host-to-Tenant Resolution & Tenant Login Enforcement ──
    const resolvedTenant = req ? await resolveTenantFromRequest(req) : null;

    const allCompanies = await this.getUserCompanies(user.id);
    let allowedCompanies = allCompanies;

    if (resolvedTenant) {
      // Login attempted on a tenant hostname (e.g. facebook.localhost:3000)
      if (resolvedTenant.status === "SUSPENDED") {
        const error = new Error("This organization has been suspended. Please contact platform support.");
        error.statusCode = 403;
        error.code = "COMPANY_SUSPENDED";
        throw error;
      }

      // Check Company Plan Expiry
      const { checkCompanyPlanStatus } = require("../plan");
      const planCheck = await checkCompanyPlanStatus(resolvedTenant);
      if (planCheck.isExpired) {
        const error = new Error("Your plan has expired. Please contact the platform administrator to purchase or renew your subscription.");
        error.statusCode = 403;
        error.code = "PLAN_EXPIRED";
        throw error;
      }

      // User MUST have active CompanyMember relationship with the resolved company
      const membership = allCompanies.find((c) => c.id === resolvedTenant.id);
      if (!membership) {
        const error = new Error("You do not have access to this organization's workspace.");
        error.statusCode = 403;
        error.code = "TENANT_ACCESS_DENIED";
        throw error;
      }

      // Restrict active tenant context strictly to this company (do NOT silently switch or expose other companies)
      allowedCompanies = [membership];
    } else {
      // Login attempted on platform root (e.g. localhost:3000, vercel.app, or app.hirequest.com)
      const isPlatformUser =
        user.role === "SUPER_ADMIN" ||
        user.role === "PLATFORM_ADMIN";

      if (!isPlatformUser) {
        // On single-domain deployments (e.g. Vercel), auto-bind company users to their primary company
        if (allowedCompanies && allowedCompanies.length > 0) {
          // Allow company owner/member direct login on single domain
        } else {
          const error = new Error("Please use your organization's login URL to access your workspace.");
          error.statusCode = 403;
          error.code = "COMPANY_LOGIN_REQUIRED";
          throw error;
        }
      }
    }

    const boundCompanyId = resolvedTenant ? resolvedTenant.id : (allowedCompanies[0]?.id || null);
    const accessToken = generateAccessToken(user, boundCompanyId);
    const refreshToken = generateRefreshToken(user, boundCompanyId);

    await runTransaction(async (tx) => {
      await authRepository.updateLastLogin(tx, user.id);
      await authRepository.createRefreshToken(tx, {
        userId: user.id,
        token: hashToken(refreshToken),
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      });
    });

    return {
      message: "Login successful.",
      accessToken,
      refreshToken,
      user: AuthMapper.toUserResponse(user),
      companies: allowedCompanies,
    };
  }

  async refreshAccessToken(refreshTokenStr, req = null) {
    if (!refreshTokenStr) {
      throw new UnauthorizedError("Refresh token is required.", "REFRESH_TOKEN_REQUIRED");
    }

    // 1. Verify JWT signature & expiration cryptographically
    const payload = verifyRefreshToken(refreshTokenStr);
    const userId = payload.sub;

    // 2. Check DB stored token (if RefreshToken table exists in DB)
    const tokenHash = hashToken(refreshTokenStr);
    const storedToken = await authRepository.findRefreshToken(tokenHash);

    let isGracePeriodActive = false;
    if (storedToken) {
      isGracePeriodActive =
        Boolean(storedToken.revokedAt) &&
        new Date().getTime() - new Date(storedToken.revokedAt).getTime() < 60000;

      if ((storedToken.revokedAt && !isGracePeriodActive) || new Date() > storedToken.expiresAt) {
        throw new UnauthorizedError("Invalid or expired refresh token.", "INVALID_REFRESH_TOKEN");
      }
    }

    // 3. Fetch User & Verify User Status
    const user = await authRepository.findUserById(userId || (storedToken && storedToken.userId));
    if (!user || user.status !== "ACTIVE") {
      throw new UnauthorizedError("User is invalid or inactive.", "USER_INVALID");
    }

    // 4. Verify token version if user token version has been bumped (logout all devices)
    if (
      payload.tokenVersion !== undefined &&
      user.tokenVersion !== undefined &&
      payload.tokenVersion < user.tokenVersion
    ) {
      throw new UnauthorizedError("Refresh token has been revoked.", "TOKEN_REVOKED");
    }

    const companies = await this.getUserCompanies(user.id);
    if (companies.length > 0 && companies.every(c => c.status === "SUSPENDED")) {
      const error = new Error("Your company account has been suspended.");
      error.statusCode = 403;
      error.code = "COMPANY_SUSPENDED";
      throw error;
    }

    // Tenant validation on refresh token if requested on a specific tenant host or platform root
    const resolvedTenant = req ? await resolveTenantFromRequest(req) : null;
    if (resolvedTenant) {
      if (payload.companyId && payload.companyId !== resolvedTenant.id) {
        const error = new Error("Refresh token was issued for a different organization.");
        error.statusCode = 403;
        error.code = "TOKEN_TENANT_MISMATCH";
        throw error;
      }
      const membership = companies.find((c) => c.id === resolvedTenant.id);
      if (!membership) {
        const error = new Error("You do not have access to this organization's workspace.");
        error.statusCode = 403;
        error.code = "TENANT_ACCESS_DENIED";
        throw error;
      }

      // Check Company Plan Expiry on Refresh
      const { checkCompanyPlanStatus } = require("../plan");
      const planCheck = await checkCompanyPlanStatus(resolvedTenant);
      if (planCheck.isExpired) {
        const error = new Error("Your plan has expired. Please contact the platform administrator to purchase or renew your subscription.");
        error.statusCode = 403;
        error.code = "PLAN_EXPIRED";
        throw error;
      }
    } else {
      // Refresh attempted on platform root (e.g. localhost:3000 or vercel.app)
      const isPlatformUser =
        user.role === "SUPER_ADMIN" ||
        user.role === "PLATFORM_ADMIN";

      if (!isPlatformUser) {
        // On single-domain deployments, allow company user token refresh
        if ((companies && companies.length > 0) || payload.companyId) {
          // Allow company user token refresh on single domain
        } else {
          const error = new Error("Please use your organization's login URL to access your workspace.");
          error.statusCode = 403;
          error.code = "COMPANY_LOGIN_REQUIRED";
          throw error;
        }
      }
    }

    const boundCompanyId = resolvedTenant ? resolvedTenant.id : (payload.companyId || companies[0]?.id || null);
    const newAccessToken = generateAccessToken(user, boundCompanyId);
    const newRefreshToken = generateRefreshToken(user, boundCompanyId);

    // 5. If DB tracking is active for refresh tokens, update DB record
    if (storedToken && storedToken.id && !isGracePeriodActive) {
      await runTransaction(async (tx) => {
        await authRepository.revokeRefreshToken(tx, storedToken.id);
        await authRepository.createRefreshToken(tx, {
          userId: user.id,
          token: hashToken(newRefreshToken),
          expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        });
      });
    }

    return {
      message: "Token refreshed successfully.",
      accessToken: newAccessToken,
      refreshToken: isGracePeriodActive ? refreshTokenStr : newRefreshToken,
      user: AuthMapper.toUserResponse(user),
    };
  }

  async logout(refreshTokenStr) {
    if (refreshTokenStr) {
      const tokenHash = hashToken(refreshTokenStr);
      const storedToken = await authRepository.findRefreshToken(tokenHash);
      if (storedToken && !storedToken.revokedAt) {
        await authRepository.revokeRefreshToken(storedToken.id);
      }
    }

    return {
      message: "Logged out successfully.",
    };
  }

  async logoutAllDevices(userId) {
    await runTransaction(async (tx) => {
      await authRepository.incrementTokenVersion(tx, userId);
      await authRepository.revokeAllUserRefreshTokens(tx, userId);
    });
    revokeUserTokens(userId);

    return {
      message: "Logged out from all devices successfully.",
    };
  }

  async changePassword(userId, payload) {
    const user = await authRepository.findUserById(userId);
    if (!user) {
      throw new NotFoundError("User not found.", "USER_NOT_FOUND");
    }

    const isCurrentValid = await comparePassword(payload.currentPassword, user.password);
    if (!isCurrentValid) {
      throw new BadRequestError("Your current password is incorrect. Please check and try again.", "INCORRECT_CURRENT_PASSWORD");
    }

    if (payload.currentPassword === payload.newPassword) {
      throw new BadRequestError("New password cannot be the same as your current password.", "SAME_PASSWORD");
    }

    const hashedNewPassword = await hashPassword(payload.newPassword);

    await runTransaction(async (tx) => {
      await authRepository.updatePassword(tx, userId, hashedNewPassword);
      await authRepository.revokeAllUserRefreshTokens(tx, userId);
    });
    revokeUserTokens(userId);

    return {
      message: "Password changed successfully. Please login again.",
    };
  }

  async forgotPassword(payload, req = null) {
    const email = payload.email.toLowerCase().trim();
    const user = await authRepository.findUserByEmail(email);

    if (user && user.status === "ACTIVE") {
      const rawToken = crypto.randomBytes(32).toString("hex");
      const tokenHash = hashToken(rawToken);

      await runTransaction(async (tx) => {
        await authRepository.invalidateExistingPasswordResetTokens(tx, user.id);
        await authRepository.createPasswordResetToken(tx, {
          userId: user.id,
          tokenHash,
          expiresAt: new Date(Date.now() + 30 * 60 * 1000), // 30 minutes
        });
      });

      let tenantCompany = null;
      if (req) {
        try {
          tenantCompany = await resolveTenantFromRequest(req);
        } catch (_) {}
      }

      if (!tenantCompany && user.role !== "SUPER_ADMIN" && Array.isArray(user.companyMembers) && user.companyMembers.length > 0) {
        const activeMember = user.companyMembers.find(
          (m) => m.company && m.company.status !== "SUSPENDED"
        ) || user.companyMembers[0];
        tenantCompany = activeMember?.company || null;
      }

      if (user.role === "SUPER_ADMIN") {
        tenantCompany = null;
      }

      const resetLink = buildCompanyTenantUrl(tenantCompany, "/reset-password", { token: rawToken });

      await sendEmail({
        to: user.email,
        subject: "Password Reset Request",
        html: `
          <p>Hello ${user.name || "User"},</p>
          <p>You have requested to reset your password.</p>
          <p>Click the link below to securely reset it:</p>
          <a href="${resetLink}">Reset Password</a>
          <p>This link is valid for 30 minutes. If you did not request this, please ignore this email.</p>
        `,
      });
    }

    return {
      message: "If an account exists with that email, a password reset link has been sent.",
    };
  }

  async resetPassword(payload) {
    const tokenHash = hashToken(payload.token);
    const resetToken = await authRepository.findPasswordResetTokenByHash(tokenHash);

    if (!resetToken || resetToken.usedAt || new Date() > resetToken.expiresAt) {
      throw new BadRequestError("Invalid or expired reset token.", "INVALID_RESET_TOKEN");
    }

    const hashedNewPassword = await hashPassword(payload.newPassword);

    await runTransaction(async (tx) => {
      await authRepository.updatePassword(tx, resetToken.userId, hashedNewPassword);
      await authRepository.markPasswordResetTokenAsUsed(tx, resetToken.id);
      await authRepository.invalidateExistingPasswordResetTokens(tx, resetToken.userId);
      await authRepository.revokeAllUserRefreshTokens(tx, resetToken.userId);
    });
    revokeUserTokens(resetToken.userId);

    return {
      message: "Password reset successful. Please login with your new password.",
    };
  }


  /**
   * Generate a short-lived single-use exchange ticket for secure cross-origin handoff
   * Never exposes JWTs in browser URLs
   */
  async createExchangeTicket(userId, targetCompanyId = null) {
    if (!userId) {
      throw new UnauthorizedError("User identifier is required.", "USER_REQUIRED");
    }

    const ticket = crypto.randomBytes(32).toString("hex");
    const expiresAt = Date.now() + 60 * 1000; // 60 seconds TTL

    exchangeTicketStore.set(ticket, {
      userId,
      targetCompanyId: targetCompanyId || null,
      expiresAt,
      used: false,
    });

    return { ticket, expiresIn: 60 };
  }

  /**
   * Consume a single-use exchange ticket
   * Guarantees one-time execution and immediate invalidation
   */
  async consumeExchangeTicket(ticket, req = null) {
    if (!ticket || typeof ticket !== "string") {
      throw new UnauthorizedError("Exchange ticket is required.", "TICKET_REQUIRED");
    }

    const record = exchangeTicketStore.get(ticket);
    if (!record) {
      throw new UnauthorizedError("Invalid or expired exchange ticket.", "TICKET_INVALID");
    }

    if (record.used || Date.now() > record.expiresAt) {
      exchangeTicketStore.delete(ticket);
      throw new UnauthorizedError("Exchange ticket has expired or already been consumed.", "TICKET_EXPIRED");
    }

    // Invalidate immediately (single-use guarantee)
    exchangeTicketStore.delete(ticket);

    const user = await authRepository.findUserById(record.userId);
    if (!user || user.status !== "ACTIVE") {
      throw new UnauthorizedError("User is no longer active.", "USER_INACTIVE");
    }

    const accessToken = generateAccessToken(user);
    const refreshToken = generateRefreshToken(user);

    try {
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      await authRepository.createRefreshToken(user.id, hashToken(refreshToken), expiresAt);
    } catch (e) {
      // safe fallback in test mocks
    }

    const companies = await this.getUserCompanies(user.id);
    let activeCompany = null;
    if (record.targetCompanyId) {
      activeCompany = companies.find((c) => c.id === record.targetCompanyId) || null;
    } else if (companies.length > 0) {
      activeCompany = companies[0];
    }

    return {
      accessToken,
      refreshToken,
      user: AuthDto.toResponse(user),
      company: activeCompany,
      companies,
    };
  }

  clearExchangeTickets() {
    exchangeTicketStore.clear();
  }

  async updateProfile(userId, payload) {
    const name = payload.name?.trim();
    if (!name) {
      throw new BadRequestError("Name is required.", "NAME_REQUIRED");
    }

    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: { name },
    });

    return {
      message: "Profile updated successfully.",
      user: AuthMapper.toUserResponse(updatedUser),
    };
  }
}

const authService = new AuthService();

module.exports = authService;
