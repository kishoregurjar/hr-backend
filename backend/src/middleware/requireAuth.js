const { verifyAccessToken } = require("../modules/auth/auth.utils");
const authRepository = require("../modules/auth/auth.repository");
const { UnauthorizedError } = require("../common/errors");
const { AppError } = require("../utils/app-error");

const userCache = new Map();
const USER_CACHE_TTL = 60 * 1000; // 60 seconds
const MAX_USER_CACHE_SIZE = 5000;
const revokedBeforeMap = new Map(); // userId -> unix timestamp (seconds)

const getCachedUser = async (userId) => {
  const cached = userCache.get(userId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.user;
  }
  const user = await authRepository.findUserById(userId);
  if (user) {
    if (userCache.size >= MAX_USER_CACHE_SIZE) {
      const oldestKey = userCache.keys().next().value;
      if (oldestKey !== undefined) userCache.delete(oldestKey);
    }
    userCache.set(userId, { user, expiresAt: Date.now() + USER_CACHE_TTL });
  }
  return user;
};

const clearUserCache = (userId) => {
  if (userId) {
    userCache.delete(userId);
  } else {
    userCache.clear();
  }
};

const revokeUserTokens = (userId) => {
  if (!userId) return;
  clearUserCache(userId);
  revokedBeforeMap.set(userId, Math.floor(Date.now() / 1000) + 1);
};

/**
 * ==========================================================
 * Require Authentication Guard Middleware
 * ==========================================================
 * Verifies Bearer JWT Access Token and binds authenticated user to req.user.
 * Checks User status as well as Company suspension status for non-Super Admins.
 * Placed directly at src/middleware/requireAuth.js matching Clean Middleware Standard.
 * Uses 60s in-memory cache to eliminate DB query latency on every request.
 * Strict Security: Supports ONLY Bearer Authorization header or HttpOnly cookie accessToken.
 * Query parameters (token, auth_token) are strictly prohibited and never accepted.
 * ==========================================================
 */
const requireAuth = async (req, res, next) => {
  try {
    let token = null;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith("Bearer ")) {
      token = authHeader.split(" ")[1];
    } else if (req.cookies?.accessToken) {
      token = req.cookies.accessToken;
    }

    if (!token) {
      throw new UnauthorizedError("Authentication token is required.", "TOKEN_REQUIRED");
    }

    const payload = verifyAccessToken(token);

    const revokedBeforeSec = revokedBeforeMap.get(payload.sub);
    if (revokedBeforeSec && (!payload.iat || payload.iat < revokedBeforeSec)) {
      throw new UnauthorizedError("Session has been revoked. Please login again.", "TOKEN_REVOKED");
    }

    const user = await getCachedUser(payload.sub);
    if (!user) {
      throw new UnauthorizedError("User no longer exists.", "USER_INVALID");
    }

    if (user.status !== "ACTIVE") {
      throw new UnauthorizedError("Your account has been deactivated. Please contact your company owner for assistance.", "ACCOUNT_DEACTIVATED");
    }

    req.user = user;
    req.tokenPayload = payload;
    if (payload.companyId) {
      req.tokenCompanyId = payload.companyId;
    }

    // Check Company Suspension for non-Super Admin users
    if (user.role !== "SUPER_ADMIN" && Array.isArray(user.companyMembers) && user.companyMembers.length > 0) {
      const requestedCompanyId =
        req.tokenCompanyId ||
        req.headers["x-company-id"] ||
        req.headers["X-Company-Id"] ||
        req.query?.companyId;

      let targetMembership = null;
      if (requestedCompanyId) {
        targetMembership = user.companyMembers.find((m) => m.companyId === requestedCompanyId);
      }
      if (!targetMembership) {
        targetMembership = user.companyMembers[0];
      }

      if (
        targetMembership?.company?.status === "SUSPENDED" ||
        user.companyMembers.every((m) => m.company?.status === "SUSPENDED")
      ) {
        throw new AppError("Your company account has been suspended. Please contact platform support.", {
          statusCode: 403,
          code: "COMPANY_SUSPENDED",
          isOperational: true,
        });
      }

      // Check Company Plan Expiry for non-Super Admin users (exempted if route explicitly sets req.allowExpiredPlan, e.g. payment renewal)
      if (targetMembership?.company && !req.allowExpiredPlan) {
        const { checkCompanyPlanStatus } = require("../modules/plan");
        const planCheck = await checkCompanyPlanStatus(targetMembership.company);
        if (planCheck.isExpired) {
          throw new AppError("Your plan has expired. Please contact the platform administrator to purchase or renew your subscription.", {
            statusCode: 403,
            code: "PLAN_EXPIRED",
            isOperational: true,
          });
        }
      }
    }

    return next();
  } catch (error) {
    return next(error);
  }
};

module.exports = requireAuth;
module.exports.requireAuth = requireAuth;
module.exports.clearUserCache = clearUserCache;
module.exports.revokeUserTokens = revokeUserTokens;

module.exports.clearCache = clearUserCache;
