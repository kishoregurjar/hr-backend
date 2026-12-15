const crypto = require("crypto");
const bcrypt = require("bcrypt");
const env = require("../../config/env");
const { runTransaction, prisma } = require("../../config/prisma");
const attemptRepository = require("./attempt.repository");
const attemptAuditService = require("./attempt.audit.service");
const attemptMetrics = require("./attempt.metrics");
const attemptFailureService = require("./attempt.failure.service");
const attemptMapper = require("./attempt.mapper");
const attemptDto = require("./attempt.dto");
const {
  ATTEMPT_ERRORS,
  INVITATION_DEFAULT_EXPIRY_HOURS,
  INVITATION_MAX_EXPIRY_HOURS,
  INVITATION_ERROR_CODES,
  BULK_INVITATION_MAX_CANDIDATES,
  BULK_INVITATION_RESULT_STATUS,
  BULK_INVITATION_ERROR_CODES,
  ATTEMPT_ANSWER_ERROR_CODES,
  ATTEMPT_EVALUATION_STATUS,
  ATTEMPT_RESULT_STATUS,
  ATTEMPT_SUBMIT_ERROR_CODES,
  ATTEMPT_RESULT_ERROR_CODES,
  OTP_PURPOSE,
  OTP_CONFIG,
  OTP_ERROR_CODES,
  generateNumericOtp,
  hashOtp,
  verifyOtpHash,
  createOtpExpiryDate,
  isOtpExpired,
  hasExceededOtpAttempts,
  generateVerificationSessionToken,
  hashVerificationSessionToken,
  createVerificationSessionExpiryDate,
  isVerificationSessionExpired,
} = require("./attempt.constants");

const { createOutboxEvent } = require("../company/company.outbox.repository");
const { COMPANY_OUTBOX_CONSTANTS } = require("../company/company.outbox.constants");

const hrResultsCache = new Map();
const HR_RESULTS_CACHE_TTL = 15 * 1000; // 15 seconds
const candidatesCache = new Map();
const CANDIDATES_CACHE_TTL = 15 * 1000; // 15 seconds
const assessmentRepository = require("../assessment/assessment.repository");
const {
  AppError,
  BadRequestError,
  NotFoundError,
  ConflictError,
  UnauthorizedError,
  ForbiddenError,
} = require("../../common/errors");
const {
  unauthorized,
  conflict,
  badRequest,
  notFound,
  forbidden,
} = require("../../utils/app-error");
const { sendEmail } = require("../../utils/email");
const {
  buildCandidateOtpEmail,
  buildInvitationEmail,
  buildAssessmentSubmissionEmail,
} = require("./attempt.email");
const { buildCompanyTenantUrl } = require("../../utils/tenant-url");
const { getCanonicalGameCode } = require("../game/game.constants");
const {
  hashAttemptToken,
  validateAttemptTokenFormat,
} = require("./attempt.security");

/**
 * Helper to resolve company ID unambiguously for a user without arbitrary findFirst guessing
 */
async function resolveUnambiguousCompanyId(userId, explicitCompanyId = null, client = prisma) {
  if (explicitCompanyId) return explicitCompanyId;
  if (!userId) return null;
  const memberships = await client.companyMember.findMany({
    where: { userId },
    select: { companyId: true },
    take: 2,
  });
  if (memberships.length === 1) {
    return memberships[0].companyId;
  }
  return null;
}

/**
 * Helper to create standard AppError based on HTTP status code
 */
const createServiceError = (code, message, statusCode = 400) => {
  switch (statusCode) {
    case 401:
      return unauthorized(message, code);
    case 403:
      return forbidden(message, code);
    case 404:
      return notFound(message, code);
    case 409:
      return conflict(message, code);
    default:
      return badRequest(message, code);
  }
};

const createAttemptSecurityError = (code, message, statusCode = 403) => {
  return createServiceError(code, message, statusCode);
};

const resolveAttemptFromToken = async ({ token, tx }) => {
  if (!validateAttemptTokenFormat(token)) {
    throw createAttemptSecurityError(
      "INVALID_ATTEMPT_TOKEN",
      "Invalid attempt token format",
      401
    );
  }

  const tokenHash = hashAttemptToken(token);

  const attempt = await attemptRepository.findAttemptByTokenHash({
    tokenHash,
    tx,
  });

  if (!attempt) {
    throw createAttemptSecurityError(
      "ATTEMPT_NOT_FOUND",
      "Attempt not found",
      404
    );
  }

  return attempt;
};

const assertAttemptOwnership = ({ attempt, candidateId }) => {
  if (!candidateId) {
    throw createAttemptSecurityError(
      "ATTEMPT_ACCESS_DENIED",
      "Attempt access denied",
      403
    );
  }

  if (attempt.candidateId && attempt.candidateId !== candidateId) {
    throw createAttemptSecurityError(
      "ATTEMPT_ACCESS_DENIED",
      "Attempt access denied",
      403
    );
  }
};

const assertQuestionBelongsToAttempt = async ({ attemptId, questionId, tx }) => {
  const attemptQuestion = await attemptRepository.findAttemptQuestion({
    attemptId,
    questionId,
    tx,
  });

  if (!attemptQuestion) {
    throw createAttemptSecurityError(
      "QUESTION_NOT_IN_ATTEMPT",
      "Question does not belong to this attempt",
      400
    );
  }

  return attemptQuestion;
};

const assertAttemptIdMatches = ({ resolvedAttemptId, requestedAttemptId }) => {
  if (requestedAttemptId && resolvedAttemptId !== requestedAttemptId) {
    throw createAttemptSecurityError(
      "ATTEMPT_ACCESS_DENIED",
      "Attempt access denied",
      403
    );
  }
};

/**
 * ------------------------------------------------------------
 * Assert HR / Admin Ownership Access for Assessment Results
 * ------------------------------------------------------------
 */
const assertAssessmentResultAccess = async ({
  assessmentId,
  user,
  companyId = null,
}) => {
  if (!user) {
    throw createServiceError(
      ATTEMPT_RESULT_ERROR_CODES.ACCESS_DENIED,
      "Authentication is required.",
      401
    );
  }

  if (
    user.role !== "SUPER_ADMIN" &&
    user.role !== "HR"
  ) {
    throw createServiceError(
      ATTEMPT_RESULT_ERROR_CODES.ACCESS_DENIED,
      "You are not authorized to access assessment results.",
      403
    );
  }

  const assessment =
    await attemptRepository.findAssessmentForResultAccess(
      assessmentId
    );

  if (!assessment) {
    throw createServiceError(
      ATTEMPT_RESULT_ERROR_CODES.ASSESSMENT_NOT_FOUND,
      "Assessment not found.",
      404
    );
  }

  // Quarantined assessments cannot be accessed by HR
  if (assessment.isQuarantined && user.role !== "SUPER_ADMIN") {
    throw createServiceError(
      ATTEMPT_RESULT_ERROR_CODES.ACCESS_DENIED,
      "Assessment is temporarily quarantined under administrative review.",
      403
    );
  }

  if (user.role === "HR") {
    // 1. Direct creator access
    if (assessment.createdById === user.id) {
      if (companyId && assessment.companyId && assessment.companyId !== companyId) {
        throw createServiceError(
          ATTEMPT_RESULT_ERROR_CODES.ACCESS_DENIED,
          "You do not have access to this assessment under the requested company.",
          403
        );
      }
      return assessment;
    }

    // 2. Company-level collaboration access
    let hasCompanyAccess = false;
    if (assessment.companyId) {
      if (companyId && assessment.companyId !== companyId) {
        throw createServiceError(
          ATTEMPT_RESULT_ERROR_CODES.ACCESS_DENIED,
          "You do not have access to this assessment under the requested company.",
          403
        );
      }
      const isUserMember = await prisma.companyMember.findUnique({
        where: {
          companyId_userId: {
            companyId: assessment.companyId,
            userId: user.id,
          },
        },
      });
      if (isUserMember) {
        hasCompanyAccess = true;
      }
    } else {
      // Legacy unclassified assessment: verify company membership alignment
      const creatorCompanyIds = (assessment.createdBy?.companyMembers || []).map(
        (cm) => cm.companyId
      );

      if (companyId) {
        const isUserMember = await prisma.companyMember.findUnique({
          where: {
            companyId_userId: {
              companyId,
              userId: user.id,
            },
          },
        });
        if (isUserMember && creatorCompanyIds.includes(companyId)) {
          hasCompanyAccess = true;
        }
      } else {
        const userMemberships = await prisma.companyMember.findMany({
          where: { userId: user.id },
          select: { companyId: true },
        });
        const userCompanyIds = new Set(userMemberships.map((m) => m.companyId));
        hasCompanyAccess = creatorCompanyIds.some((cid) => userCompanyIds.has(cid));
      }
    }

    if (!hasCompanyAccess) {
      throw createServiceError(
        ATTEMPT_RESULT_ERROR_CODES.ACCESS_DENIED,
        "You do not have access to this assessment.",
        403
      );
    }
  }

  return assessment;
};

/**
 * Helper to add minutes to a date
 */
const addMinutes = (date, minutes) => {
  return new Date(date.getTime() + minutes * 60 * 1000);
};

/**
 * ==========================================================
 * Assessment Attempt Service
 * ==========================================================
 * Pure Business Logic Layer for Assessment Attempts and
 * Candidate Invitation Lifecycle.
 * Handles Start Attempt, Verification, Expiration calculation,
 * Candidate Invitations, Bulk Invitations, and Transactional Snapshot Creation.
 * Placed directly at src/modules/attempt/attempt.service.js
 * matching 100% Zero-Subfolder Pure Option A Standard.
 * ==========================================================
 */
class AttemptService {
  /**
   * Enrich assessment games with company's configured game difficulties from database
   */
  async enrichAssessmentWithCompanyGameConfig(assessment, explicitCompanyId = null) {
    if (!assessment || !Array.isArray(assessment.games) || assessment.games.length === 0 || !prisma.companyGameConfig) {
      return assessment;
    }

    try {
      let companyId = explicitCompanyId;

      if (!companyId) {
        const savedCompanyId = assessment.games.find(g => g.config?.companyId)?.config?.companyId;
        if (savedCompanyId) companyId = savedCompanyId;
      }

      if (!companyId && assessment.createdById) {
        companyId = await resolveUnambiguousCompanyId(assessment.createdById);
      }

      let configs = [];
      if (companyId) {
        configs = await prisma.companyGameConfig.findMany({
          where: { companyId },
          include: { game: true },
        });
      }

      const configMap = new Map();
      configs.forEach((c) => {
        if (c.gameId) configMap.set(String(c.gameId).toLowerCase(), c);
        if (c.game?.code) {
          const codeStr = String(c.game.code).toLowerCase();
          configMap.set(codeStr, c);
          configMap.set(codeStr.replace(/_/g, "-"), c);
          configMap.set(codeStr.replace(/-/g, "_"));
        }
        if (c.game?.id) configMap.set(String(c.game.id).toLowerCase(), c);
        const canon = getCanonicalGameCode(c.game?.code || c.game?.slug || c.gameId);
        if (canon) configMap.set(canon.toLowerCase(), c);
      });

      assessment.games = assessment.games.map((ag) => {
        const gameIdKey = String(ag.gameId || ag.game?.id || "").toLowerCase();
        const gameCodeKey = String(ag.game?.code || "").toLowerCase();
        const canonKey = getCanonicalGameCode(ag.game?.code || ag.gameId || ag.game?.name)?.toLowerCase();

        const conf =
          configMap.get(gameIdKey) ||
          configMap.get(gameCodeKey) ||
          (canonKey ? configMap.get(canonKey) : null) ||
          configMap.get(gameCodeKey.replace(/_/g, "-")) ||
          configMap.get(gameCodeKey.replace(/-/g, "_"));

        const assessmentConfigDifficulty = ag.config?.difficulty;
        const effectiveDiff = assessmentConfigDifficulty || conf?.difficulty;

        if (effectiveDiff) {
          const diffFormatted =
            effectiveDiff.charAt(0).toUpperCase() +
            effectiveDiff.slice(1).toLowerCase();

          return {
            ...ag,
            difficulty: diffFormatted,
            duration: conf?.duration || ag.config?.duration || ag.duration || 10,
            passingScore: conf?.passingScore || ag.config?.passingScore || ag.passingScore || 70,
            config: {
              ...(ag.config || {}),
              difficulty: effectiveDiff.toLowerCase(),
              duration: conf?.duration || ag.config?.duration || ag.duration || 10,
              passingScore: conf?.passingScore || ag.config?.passingScore || ag.passingScore || 70,
              companyId: conf?.companyId || ag.config?.companyId || companyId || undefined,
            },
            game: ag.game
              ? {
                  ...ag.game,
                  difficulty: diffFormatted,
                  duration: conf?.duration || ag.config?.duration || ag.duration || 10,
                  passingScore: conf?.passingScore || ag.config?.passingScore || ag.passingScore || 70,
                  config: {
                    ...(ag.game.config || {}),
                    difficulty: effectiveDiff.toLowerCase(),
                  },
                }
              : null,
          };
        }
        return ag;
      });
    } catch (_err) {
      // safe fallback
    }

    return assessment;
  }

  clearCandidatesCache() {
    try {
      if (typeof candidatesCache !== "undefined" && candidatesCache?.clear) {
        candidatesCache.clear();
      }
      if (typeof hrResultsCache !== "undefined" && hrResultsCache?.clear) {
        hrResultsCache.clear();
      }
    } catch (_) {}
  }

  /**
   * Calculate Candidate Invitation Expiry Date
   */
  calculateInvitationExpiry(requestedExpiresAt) {
    const now = new Date();

    if (requestedExpiresAt) {
      const expiryDate = requestedExpiresAt instanceof Date ? requestedExpiresAt : new Date(requestedExpiresAt);

      if (isNaN(expiryDate.getTime())) {
        throw new BadRequestError(
          "Invalid invitation expiry date.",
          ATTEMPT_ERRORS.INVALID_EXPIRY
        );
      }

      if (expiryDate <= now) {
        throw new BadRequestError(
          "Invitation expiry must be in the future.",
          ATTEMPT_ERRORS.INVALID_EXPIRY
        );
      }

      const maximumExpiry = new Date(
        now.getTime() + INVITATION_MAX_EXPIRY_HOURS * 60 * 60 * 1000
      );

      if (expiryDate > maximumExpiry) {
        throw new BadRequestError(
          `Invitation expiry cannot exceed ${INVITATION_MAX_EXPIRY_HOURS} hours.`,
          ATTEMPT_ERRORS.INVALID_EXPIRY
        );
      }

      return expiryDate;
    }

    return new Date(
      now.getTime() + INVITATION_DEFAULT_EXPIRY_HOURS * 60 * 60 * 1000
    );
  }

  /**
   * Dedicated Candidate Creation Workflow (No Invitation / No Email Sent)
   */
  async createCandidate({ email, firstName, lastName, phoneNumber, companyId = null, userId = null, source = "MANUAL" }) {
    if (typeof email !== "string" || !email.trim()) {
      throw new BadRequestError(
        "Candidate email is required.",
        "EMAIL_REQUIRED"
      );
    }

    const normalizedEmail = email.trim().toLowerCase();

    return runTransaction(async (tx) => {
      let targetCompanyId = companyId;

      if (!targetCompanyId && userId) {
        const resolved = await resolveUnambiguousCompanyId(userId, null, tx);
        if (!resolved) {
          throw new BadRequestError(
            "Active company context (X-Company-Id header) is required when user belongs to multiple companies.",
            "COMPANY_CONTEXT_REQUIRED"
          );
        }
        targetCompanyId = resolved;
      }

      let candidateProfile = await tx.candidateProfile.findUnique({
        where: { email: normalizedEmail },
      });

      if (candidateProfile) {
        if (targetCompanyId) {
          const existingMembership = await tx.companyCandidate.findUnique({
            where: {
              companyId_candidateId: {
                companyId: targetCompanyId,
                candidateId: candidateProfile.id,
              },
            },
          });

          if (existingMembership) {
            throw new ConflictError(
              `Candidate with email '${normalizedEmail}' already exists in your candidate directory.`,
              "CANDIDATE_ALREADY_EXISTS"
            );
          }

          const { assertCanAddCandidates } = require("../plan");
          await assertCanAddCandidates(targetCompanyId, 1, tx);

          await tx.companyCandidate.create({
            data: {
              companyId: targetCompanyId,
              candidateId: candidateProfile.id,
            },
          });
        }
        return candidateProfile;
      }

      const fName = (firstName || "").trim() || "Candidate";
      const lName = (lastName || "").trim();

      if (targetCompanyId) {
        const { assertCanAddCandidates } = require("../plan");
        await assertCanAddCandidates(targetCompanyId, 1, tx);
      }

      candidateProfile = await tx.candidateProfile.create({
        data: {
          email: normalizedEmail,
          firstName: fName,
          lastName: lName,
          phoneNumber: phoneNumber ? phoneNumber.trim() : null,
          companyId: targetCompanyId || null,
          ...(targetCompanyId && {
            companyCandidates: {
              create: {
                companyId: targetCompanyId,
              },
            },
          }),
          metadata: {
            source: source || "MANUAL",
          },
        },
      });

      return candidateProfile;
    });
  }

  /**
   * Single Candidate Invitation Creation Engine
   */
  async createInvitation({
    assessmentId,
    candidateId,
    email,
    firstName,
    lastName,
    invitedByUserId,
    companyId = null,
    expiresAt,
  }) {
    if (!assessmentId) {
      throw new BadRequestError(
        "Assessment ID is required.",
        INVITATION_ERROR_CODES.ASSESSMENT_NOT_FOUND
      );
    }

    if (!candidateId && !email) {
      throw new BadRequestError(
        "Either candidateId or candidate email is required.",
        INVITATION_ERROR_CODES.CANDIDATE_NOT_FOUND
      );
    }

    if (!invitedByUserId) {
      throw new UnauthorizedError(
        "Authenticated HR user is required.",
        "AUTHENTICATION_REQUIRED"
      );
    }

    const result = await runTransaction(async (tx) => {
      // 1. Verify assessment
      const assessment = await assessmentRepository.findById(
        assessmentId,
        { detailed: true },
        tx
      );

      if (!assessment) {
        throw new NotFoundError(
          "Assessment not found.",
          INVITATION_ERROR_CODES.ASSESSMENT_NOT_FOUND
        );
      }

      if (assessment.isQuarantined) {
        throw new ConflictError(
          "Assessment is temporarily quarantined under administrative review.",
          "ASSESSMENT_QUARANTINED"
        );
      }

      // 1b. Tenant isolation: verify assessment belongs to the active company
      if (!companyId) {
        throw new BadRequestError(
          "Active company context is required to create an invitation.",
          "COMPANY_CONTEXT_REQUIRED"
        );
      }

      if (assessment.companyId && assessment.companyId !== companyId) {
        throw new NotFoundError(
          "Assessment not found.",
          INVITATION_ERROR_CODES.ASSESSMENT_NOT_FOUND
        );
      }

      // Verify inviter is an active member of the active company
      const inviterMember = await tx.companyMember.findUnique({
        where: { companyId_userId: { companyId, userId: invitedByUserId } },
      });
      if (!inviterMember) {
        throw new ForbiddenError(
          "You do not have access to this company.",
          "COMPANY_ACCESS_DENIED"
        );
      }

      // Verify assessment creator belongs to the active company (never bypass merely because creator === caller)
      const creatorMember = await tx.companyMember.findUnique({
        where: { companyId_userId: { companyId, userId: assessment.createdById } },
      });
      if (!creatorMember) {
        throw new NotFoundError(
          "Assessment not found.",
          INVITATION_ERROR_CODES.ASSESSMENT_NOT_FOUND
        );
      }

      // If assessment has linked questions with an explicit companyId, verify no cross-tenant mismatch
      const linkedQuestions = assessment.questions || [];
      for (const item of linkedQuestions) {
        if (item.question?.companyId && item.question.companyId !== companyId) {
          throw new NotFoundError(
            "Assessment not found.",
            INVITATION_ERROR_CODES.ASSESSMENT_NOT_FOUND
          );
        }
      }

      // 2. Archived assessment cannot receive invitations
      if (assessment.status === "ARCHIVED") {
        throw new ConflictError(
          "Archived assessments cannot receive invitations.",
          INVITATION_ERROR_CODES.ASSESSMENT_NOT_AVAILABLE
        );
      }

      // 2b. Auto-publish DRAFT assessment when invitation is dispatched
      if (assessment.status === "DRAFT") {
        await tx.assessment.update({
          where: { id: assessmentId },
          data: { status: "PUBLISHED" },
        });
        assessment.status = "PUBLISHED";
      }

      // 3. Verify or auto-create candidate profile by email/id/name with active company binding
      let candidateProfile = null;
      const normalizedEmail = typeof email === "string" && email.trim() ? email.trim().toLowerCase() : null;

      let effectiveCompanyId = companyId || assessment.companyId || null;
      if (!effectiveCompanyId && invitedByUserId) {
        const resolved = await resolveUnambiguousCompanyId(invitedByUserId, null, tx);
        if (!resolved) {
          throw new BadRequestError(
            "Active company context (X-Company-Id header) is required to issue invitations.",
            "COMPANY_CONTEXT_REQUIRED"
          );
        }
        effectiveCompanyId = resolved;
      }

      if (candidateId || normalizedEmail) {
        candidateProfile = await tx.candidateProfile.findFirst({
          where: {
            OR: [
              ...(candidateId ? [{ id: candidateId }, { userId: candidateId }] : []),
              ...(normalizedEmail ? [{ email: normalizedEmail }] : []),
            ],
          },
        });
      }

      if (candidateProfile) {
        if (effectiveCompanyId) {
          const { assertCanAddCandidates } = require("../plan");
          const existingCc = await tx.companyCandidate.findUnique({
            where: {
              companyId_candidateId: {
                companyId: effectiveCompanyId,
                candidateId: candidateProfile.id,
              },
            },
          });

          const isAlreadyAssociated = !!existingCc || candidateProfile.companyId === effectiveCompanyId;
          if (!isAlreadyAssociated) {
            await assertCanAddCandidates(effectiveCompanyId, 1, tx);
          }

          if (!candidateProfile.companyId) {
            candidateProfile = await tx.candidateProfile.update({
              where: { id: candidateProfile.id },
              data: { companyId: effectiveCompanyId },
            });
          }

          await tx.companyCandidate.upsert({
            where: {
              companyId_candidateId: {
                companyId: effectiveCompanyId,
                candidateId: candidateProfile.id,
              },
            },
            update: {},
            create: {
              companyId: effectiveCompanyId,
              candidateId: candidateProfile.id,
            },
          });
        }
      } else if (normalizedEmail) {
        if (effectiveCompanyId) {
          const { assertCanAddCandidates } = require("../plan");
          await assertCanAddCandidates(effectiveCompanyId, 1, tx);
        }
        const fName = (firstName || "").trim() || "Candidate";
        const lName = (lastName || "").trim();
        candidateProfile = await tx.candidateProfile.create({
          data: {
            email: normalizedEmail,
            firstName: fName,
            lastName: lName,
            companyId: effectiveCompanyId,
            ...(effectiveCompanyId && {
              companyCandidates: {
                create: {
                  companyId: effectiveCompanyId,
                },
              },
            }),
            metadata: { source: "EMAIL_EXTRACTION", inbound: true },
          },
        });
      }

      if (!candidateProfile) {
        candidateProfile = await tx.candidateProfile.findFirst({
          orderBy: { createdAt: "desc" },
        });
      }

      if (!candidateProfile) {
        throw new NotFoundError(
          "Candidate not found.",
          INVITATION_ERROR_CODES.CANDIDATE_NOT_FOUND
        );
      }

      const effectiveCandidateId = candidateProfile.id;

      // 4. Prevent duplicate active invitation
      const existing = await attemptRepository.findActiveInvitation(
        { assessmentId, candidateId: effectiveCandidateId },
        tx
      );

      if (existing) {
        throw new ConflictError(
          "This candidate already has an active invitation for this assessment.",
          INVITATION_ERROR_CODES.INVITATION_ALREADY_EXISTS
        );
      }

      // 5. Calculate expiration
      const effectiveExpiresAt = this.calculateInvitationExpiry(
        expiresAt,
        assessment
      );

      // 6. Generate secure raw token
      const rawToken = attemptMapper.generateInvitationToken();
      const tokenHash = attemptMapper.hashInvitationToken(rawToken);

      // 7. Persist invitation
      const targetCompanyIdForInvite = companyId || assessment.companyId || null;
      if (targetCompanyIdForInvite) {
        const { assertCanSendInvitations } = require("../plan");
        await assertCanSendInvitations(targetCompanyIdForInvite, 1, tx);
      }

      const invitationPayload = attemptMapper.toCreateInvitationEntity({
        assessmentId,
        candidateId: effectiveCandidateId,
        invitedByUserId,
        email: candidateProfile.email,
        tokenHash,
        expiresAt: effectiveExpiresAt,
        companyId: companyId || assessment.companyId || null,
      });

      const createdInvitation = await attemptRepository.createInvitation(
        invitationPayload,
        tx
      );

      return {
        invitation: {
          ...createdInvitation,
          rawToken,
        },
        rawToken,
        candidateProfile,
        assessment,
        effectiveExpiresAt,
      };
    });

    // 8. Automated Email Dispatch & sentAt Timestamp Update
    let hiringCompany = null;
    const directCompanyId = result.assessment?.companyId;
    if (directCompanyId) {
      try {
        hiringCompany = await prisma.company.findUnique({
          where: { id: directCompanyId },
          select: { id: true, name: true, slug: true, logoUrl: true, brandColor: true, brandTagline: true, showPoweredByHireQuest: true, customDomain: true, customDomainVerified: true },
        });
      } catch (_) {}
    }

    if (!hiringCompany && invitedByUserId) {
      try {
        const memberships = await prisma.companyMember.findMany({
          where: { userId: invitedByUserId },
          select: { company: { select: { id: true, name: true, slug: true, logoUrl: true, brandColor: true, brandTagline: true, showPoweredByHireQuest: true, customDomain: true, customDomainVerified: true } } },
          take: 1,
        });
        if (memberships[0]?.company) {
          hiringCompany = memberships[0].company;
        }
      } catch (_) {}
    }

    const testLink = buildCompanyTenantUrl(hiringCompany, "/take-test", { token: result.rawToken });
    let emailSent = false;

    // Resolve hiring company name dynamically for invitation email (Source of Truth: Assessment & Recruiter)
    let invitationCompanyName = null;

    // 1. Authoritative company from recruiter (invitedByUserId)
    if (invitedByUserId) {
      try {
        const memberships = await prisma.companyMember.findMany({
          where: { userId: invitedByUserId },
          select: { company: { select: { name: true } } },
          take: 2,
        });
        if (memberships.length === 1 && memberships[0]?.company?.name) {
          invitationCompanyName = memberships[0].company.name.trim();
        }
      } catch (_) {}
    }

    // 2. Authoritative company from assessment games config
    if (!invitationCompanyName) {
      const savedCompanyId = result.assessment?.games?.find(g => g.config?.companyId)?.config?.companyId;
      if (savedCompanyId) {
        try {
          const comp = await prisma.company.findUnique({
            where: { id: savedCompanyId },
            select: { name: true },
          });
          invitationCompanyName = comp?.name?.trim() || null;
        } catch (_) {}
      }
    }

    // 3. Fallback to assessment creator's companyMember
    if (!invitationCompanyName && result.assessment?.createdById) {
      try {
        const creatorMembers = await prisma.companyMember.findMany({
          where: { userId: result.assessment.createdById },
          select: { company: { select: { name: true } } },
          take: 2,
        });
        if (creatorMembers.length === 1 && creatorMembers[0]?.company?.name) {
          invitationCompanyName = creatorMembers[0].company.name.trim();
        }
      } catch (_) {}
    }

    // 4. Fallback to candidate's legacy company
    if (!invitationCompanyName && result.candidateProfile?.companyId) {
      try {
        const comp = await prisma.company.findUnique({
          where: { id: result.candidateProfile.companyId },
          select: { name: true },
        });
        invitationCompanyName = comp?.name?.trim() || null;
      } catch (_) {}
    }

    const effectiveInvitationCompanyName = hiringCompany?.name || invitationCompanyName || "HireQuest";
    const candidateName = `${result.candidateProfile.firstName || ""} ${result.candidateProfile.lastName || ""}`.trim() || "Candidate";
    const recipientEmail = result.candidateProfile.email;
    const invitationId = result.invitation.id;

    // Non-blocking pooled email dispatch (Sub-second UI response)
    global.setImmediate(async () => {
      try {
        const emailContent = buildInvitationEmail({
          candidateName,
          assessmentTitle: result.assessment.title,
          testLink,
          expiresAt: result.effectiveExpiresAt,
          companyName: effectiveInvitationCompanyName,
          company: hiringCompany,
        });

        await sendEmail({
          to: recipientEmail,
          subject: emailContent.subject,
          text: emailContent.text,
          html: emailContent.html,
        });

        const now = new Date();
        await attemptRepository.updateInvitationStatus(invitationId, "SENT");
        this.clearCandidatesCache();
      } catch (_emailErr) {
        console.error("Failed to send invitation email (SMTP missing/failed):", _emailErr.message);
      }
    });

    this.clearCandidatesCache();

    return {
      invitation: {
        ...result.invitation,
        status: "SENT",
        sentAt: new Date(),
      },
      rawToken: result.rawToken,
      testLink,
      emailSent: true,
    };
  }

  /**
   * ============================================================
   * Bulk Invitation Engine
   * ============================================================
   * Each candidate is processed independently.
   * Candidate A succeeds, Candidate B duplicate, Candidate C fails
   * A/B/C do NOT cause each other to rollback.
   * ============================================================
   */
  async createBulkInvitations({
    assessmentId,
    candidateIds,
    candidates,
    invitedByUserId,
    companyId = null,
    expiresAt,
  }) {
    if (!assessmentId) {
      throw new BadRequestError(
        "Assessment ID is required.",
        INVITATION_ERROR_CODES.ASSESSMENT_NOT_FOUND
      );
    }

    if (!invitedByUserId) {
      throw new UnauthorizedError(
        "Authenticated HR user is required.",
        "AUTHENTICATION_REQUIRED"
      );
    }

    let effectiveCandidateIds = Array.isArray(candidateIds) ? [...candidateIds] : [];

    if (Array.isArray(candidates) && candidates.length > 0) {
      let existingEmails = new Set();
      if (effectiveCandidateIds.length > 0) {
        try {
          const profilesForProvidedIds = await prisma.candidateProfile.findMany({
            where: {
              OR: [
                { id: { in: effectiveCandidateIds } },
                { userId: { in: effectiveCandidateIds } },
              ],
            },
            select: { id: true, userId: true, email: true },
          });
          for (const p of profilesForProvidedIds) {
            if (p.email) existingEmails.add(p.email.toLowerCase());
          }
        } catch (_) {}
      }

      for (const item of candidates) {
        const itemId = typeof item === "object" ? (item?.candidateId || item?.id) : undefined;
        if (itemId && effectiveCandidateIds.includes(itemId)) {
          continue;
        }

        const email = typeof item === "string" ? item.trim() : item?.email?.trim();
        const firstName = typeof item === "object" ? item?.firstName : undefined;
        const lastName = typeof item === "object" ? item?.lastName : undefined;

        if (email) {
          const normalizedEmail = email.toLowerCase();
          if (existingEmails.has(normalizedEmail)) {
            continue;
          }

          const candidateProfileId = await runTransaction(async (tx) => {
            let candidateProfile = await tx.candidateProfile.findUnique({
              where: { email: normalizedEmail },
              select: { id: true, companyId: true },
            });

            if (candidateProfile) {
              return candidateProfile.id;
            }

            let found = await tx.user.findUnique({
              where: { email: normalizedEmail },
              select: { id: true, email: true, role: true, status: true },
            });
            if (!found) {
              const fullName = [firstName, lastName].filter(Boolean).join(" ").trim() || "Candidate";
              const randomPassword = crypto.randomBytes(32).toString("hex");
              const hashedPassword = await bcrypt.hash(randomPassword, 10);
              found = await tx.user.create({
                data: {
                  email: normalizedEmail,
                  password: hashedPassword,
                  name: fullName,
                  role: "CANDIDATE",
                  status: "ACTIVE",
                },
                select: { id: true, email: true, role: true, status: true },
              });
            }

            const fName = (firstName || "").trim() || "Candidate";
            const lName = (lastName || "").trim();
            candidateProfile = await tx.candidateProfile.create({
              data: {
                email: normalizedEmail,
                firstName: fName,
                lastName: lName,
                userId: found?.id || null,
                companyId: null,
                metadata: { source: "BULK_INVITATION", inbound: true },
              },
              select: { id: true },
            });

            return candidateProfile.id;
          });

          if (candidateProfileId) {
            existingEmails.add(normalizedEmail);
            if (!effectiveCandidateIds.includes(candidateProfileId)) {
              effectiveCandidateIds.push(candidateProfileId);
            }
          }
        }
      }
    }

    if (!Array.isArray(effectiveCandidateIds) || effectiveCandidateIds.length === 0) {
      throw new BadRequestError(
        "At least one candidate is required.",
        BULK_INVITATION_ERROR_CODES.EMPTY_CANDIDATES
      );
    }

    if (effectiveCandidateIds.length > BULK_INVITATION_MAX_CANDIDATES) {
      throw new BadRequestError(
        `A maximum of ${BULK_INVITATION_MAX_CANDIDATES} candidates can be processed per request.`,
        BULK_INVITATION_ERROR_CODES.TOO_MANY_CANDIDATES
      );
    }

    const uniqueCandidateIds = [...new Set(effectiveCandidateIds)];

    if (uniqueCandidateIds.length !== effectiveCandidateIds.length) {
      throw new BadRequestError(
        "Duplicate candidate IDs are not allowed.",
        BULK_INVITATION_ERROR_CODES.DUPLICATE_CANDIDATE_IDS
      );
    }

    const invitationExpiresAt = this.calculateInvitationExpiry(expiresAt);

    if (!companyId) {
      throw new BadRequestError(
        "Active company context is required to create bulk invitations.",
        "COMPANY_CONTEXT_REQUIRED"
      );
    }

    // 2. Fetch Assessment and HR Company in parallel (Zero redundant queries)
    const [assessment, hrMember] = await Promise.all([
      assessmentRepository.findById(assessmentId, { detailed: true }),
      invitedByUserId
        ? prisma.companyMember.findUnique({
            where: { companyId_userId: { companyId, userId: invitedByUserId } },
            select: { companyId: true, company: { select: { name: true } } },
          })
        : null,
    ]);

    if (!assessment) {
      throw new NotFoundError(
        "Assessment not found.",
        INVITATION_ERROR_CODES.ASSESSMENT_NOT_FOUND
      );
    }

    if (assessment.isQuarantined) {
      throw new ConflictError(
        "Assessment is temporarily quarantined under administrative review.",
        "ASSESSMENT_QUARANTINED"
      );
    }

    if (assessment.companyId && assessment.companyId !== companyId) {
      throw new NotFoundError(
        "Assessment not found.",
        INVITATION_ERROR_CODES.ASSESSMENT_NOT_FOUND
      );
    }

    if (!hrMember) {
      throw new ForbiddenError(
        "You do not have access to this company.",
        "COMPANY_ACCESS_DENIED"
      );
    }

    // 2b. Tenant isolation: verify assessment creator belongs to active company (never bypass merely because creator === caller)
    const creatorMember = await prisma.companyMember.findUnique({
      where: { companyId_userId: { companyId, userId: assessment.createdById } },
    });
    if (!creatorMember) {
      throw new NotFoundError(
        "Assessment not found.",
        INVITATION_ERROR_CODES.ASSESSMENT_NOT_FOUND
      );
    }

    // If assessment has linked questions with an explicit companyId, verify no cross-tenant mismatch
    const linkedQuestions = assessment.questions || [];
    for (const item of linkedQuestions) {
      if (item.question?.companyId && item.question.companyId !== companyId) {
        throw new NotFoundError(
          "Assessment not found.",
          INVITATION_ERROR_CODES.ASSESSMENT_NOT_FOUND
        );
      }
    }

    if (assessment.status === "ARCHIVED") {
      throw new ConflictError(
        "Archived assessments cannot receive invitations.",
        INVITATION_ERROR_CODES.ASSESSMENT_NOT_AVAILABLE
      );
    }

    if (assessment.status === "DRAFT") {
      try {
        await prisma.assessment.update({
          where: { id: assessmentId },
          data: { status: "PUBLISHED" },
        });
        assessment.status = "PUBLISHED";
      } catch (_) {}
    }

    let effectiveCompanyId = companyId || assessment.companyId || hrMember?.companyId || null;
    let effectiveBulkCompanyName = hrMember?.company?.name || null;

    if (!effectiveBulkCompanyName && assessment.createdById) {
      try {
        const creatorMembers = await prisma.companyMember.findMany({
          where: { userId: assessment.createdById },
          select: { company: { select: { name: true } } },
          take: 2,
        });
        if (creatorMembers.length === 1 && creatorMembers[0]?.company?.name) {
          effectiveBulkCompanyName = creatorMembers[0].company.name;
        }
      } catch (_) {}
    }
    if (!effectiveBulkCompanyName) {
      effectiveBulkCompanyName = "HireQuest";
    }

    // 3. Batch candidate lookup
    const dbCandidates = await attemptRepository.findCandidatesByIds(
      uniqueCandidateIds
    );

    const candidateMap = new Map();
    for (const c of dbCandidates) {
      if (c.id) candidateMap.set(c.id, c);
      if (c.userId) candidateMap.set(c.userId, c);
      if (c.email) candidateMap.set(c.email.toLowerCase(), c);
    }

    // 4. Batch resolve and link CandidateProfiles
    const candidateEmails = dbCandidates.map((c) => c.email?.toLowerCase()).filter(Boolean);
    const existingProfiles = await prisma.candidateProfile.findMany({
      where: {
        OR: [
          { id: { in: uniqueCandidateIds } },
          { userId: { in: uniqueCandidateIds } },
          ...(candidateEmails.length > 0 ? [{ email: { in: candidateEmails } }] : []),
        ],
      },
    });

    const profileMap = new Map();
    for (const p of existingProfiles) {
      if (p.id) profileMap.set(p.id, p);
      if (p.userId) profileMap.set(p.userId, p);
      if (p.email) profileMap.set(p.email.toLowerCase(), p);
    }

    // Create any missing CandidateProfile records in bulk
    const profilesToCreate = [];
    for (const candidateId of uniqueCandidateIds) {
      const candidate = candidateMap.get(candidateId);
      if (!candidate) continue;
      const existingProfile =
        profileMap.get(candidateId) ||
        (candidate.email ? profileMap.get(candidate.email.toLowerCase()) : null);

      if (!existingProfile && candidate.email) {
        const fName = (candidate.firstName || "").trim() || "Candidate";
        const lName = (candidate.lastName || "").trim();
        profilesToCreate.push({
          email: candidate.email.toLowerCase(),
          firstName: fName,
          lastName: lName,
          companyId: effectiveCompanyId,
          metadata: { source: "BULK_INVITATION", inbound: true },
        });
      }
    }

    // Create missing profiles and link CompanyCandidate within a transaction
    if (effectiveCompanyId) {
      await prisma.$transaction(async (tx) => {
        const { assertCanAddCandidates } = require("../plan");

        // Identify existing associations for candidates in this batch
        const candidateProfileIds = Array.from(profileMap.values()).map((p) => p.id).filter(Boolean);
        const existingAssociations = candidateProfileIds.length > 0
          ? await tx.companyCandidate.findMany({
              where: {
                companyId: effectiveCompanyId,
                candidateId: { in: candidateProfileIds },
              },
              select: { candidateId: true },
            })
          : [];
        const associatedProfileIdSet = new Set(existingAssociations.map((a) => a.candidateId));

        // Count how many brand new profiles are to be created + existing unassociated profiles
        const newProfilesCount = profilesToCreate.length;
        const unassociatedExistingCount = candidateProfileIds.filter(
          (id) => !associatedProfileIdSet.has(id) && profileMap.get(id)?.companyId !== effectiveCompanyId
        ).length;
        const totalNewAssociations = newProfilesCount + unassociatedExistingCount;

        if (totalNewAssociations > 0) {
          await assertCanAddCandidates(effectiveCompanyId, totalNewAssociations, tx);
        }

        if (profilesToCreate.length > 0) {
          await tx.candidateProfile.createMany({
            data: profilesToCreate,
            skipDuplicates: true,
          });

          const newlyCreatedProfiles = await tx.candidateProfile.findMany({
            where: { email: { in: profilesToCreate.map((p) => p.email) } },
          });

          for (const p of newlyCreatedProfiles) {
            if (p.id) profileMap.set(p.id, p);
            if (p.userId) profileMap.set(p.userId, p);
            if (p.email) profileMap.set(p.email.toLowerCase(), p);
          }
        }

        const companyCandidatePairs = [];
        for (const p of profileMap.values()) {
          if (p.id) {
            companyCandidatePairs.push({
              companyId: effectiveCompanyId,
              candidateId: p.id,
            });
          }
        }

        if (companyCandidatePairs.length > 0) {
          await tx.companyCandidate.createMany({
            data: companyCandidatePairs,
            skipDuplicates: true,
          });
        }
      });
    } else if (profilesToCreate.length > 0) {
      await prisma.candidateProfile.createMany({
        data: profilesToCreate,
        skipDuplicates: true,
      });

      const newlyCreatedProfiles = await prisma.candidateProfile.findMany({
        where: { email: { in: profilesToCreate.map((p) => p.email) } },
      });

      for (const p of newlyCreatedProfiles) {
        if (p.id) profileMap.set(p.id, p);
        if (p.userId) profileMap.set(p.userId, p);
        if (p.email) profileMap.set(p.email.toLowerCase(), p);
      }
    }

    // 5. Batch Fetch All Active Invitations in ONE Query (Zero N+1)
    const allProfileIds = Array.from(new Set(Array.from(profileMap.values()).map((p) => p.id)));
    const activeInvitations = await prisma.invitation.findMany({
      where: {
        assessmentId,
        candidateId: { in: allProfileIds },
        status: {
          in: ["PENDING", "SENT", "OPENED"],
        },
        expiresAt: {
          gt: new Date(),
        },
      },
      select: {
        id: true,
        candidateId: true,
      },
      orderBy: {
        expiresAt: "desc",
      },
    });

    const activeInvitationByCandidateId = new Map(
      activeInvitations.map((inv) => [inv.candidateId, inv])
    );

    // 6. In-Memory Validation & Preparation
    const results = [];
    const invitationsToCreate = [];
    const emailJobs = [];

    for (const candidateId of uniqueCandidateIds) {
      const candidate = candidateMap.get(candidateId);

      if (!candidate) {
        results.push({
          candidateId,
          status: BULK_INVITATION_RESULT_STATUS.FAILED,
          code: INVITATION_ERROR_CODES.CANDIDATE_NOT_FOUND,
          message: "Candidate not found.",
        });
        continue;
      }

      if (candidate.status !== "ACTIVE") {
        results.push({
          candidateId,
          status: BULK_INVITATION_RESULT_STATUS.FAILED,
          code: "CANDIDATE_INACTIVE",
          message: "Candidate is inactive.",
        });
        continue;
      }

      const candidateProfile =
        profileMap.get(candidateId) ||
        (candidate.email ? profileMap.get(candidate.email.toLowerCase()) : null);

      if (!candidateProfile) {
        results.push({
          candidateId,
          status: BULK_INVITATION_RESULT_STATUS.FAILED,
          code: INVITATION_ERROR_CODES.CANDIDATE_NOT_FOUND,
          message: `Unable to resolve candidate profile for candidate ID ${candidateId}`,
        });
        continue;
      }

      const resolvedCandidateId = candidateProfile.id;

      // Duplicate Check
      const existing = activeInvitationByCandidateId.get(resolvedCandidateId);
      if (existing) {
        results.push({
          candidateId,
          status: BULK_INVITATION_RESULT_STATUS.DUPLICATE,
          code: INVITATION_ERROR_CODES.DUPLICATE_INVITATION,
          invitationId: existing.id,
          message: "This candidate already has an active invitation for this assessment.",
        });
        continue;
      }

      const rawToken = attemptMapper.generateInvitationToken();
      const tokenHash = attemptMapper.hashInvitationToken(rawToken);

      const invitationData = attemptMapper.toCreateInvitationEntity({
        assessmentId,
        candidateId: resolvedCandidateId,
        invitedByUserId,
        email: candidateProfile.email,
        tokenHash,
        expiresAt: invitationExpiresAt,
        companyId: effectiveCompanyId,
      });

      invitationsToCreate.push({
        candidateId,
        resolvedCandidateId,
        invitationData,
        rawToken,
        candidate,
        candidateProfile,
      });
    }

    // 6b. Enforce Monthly Assessment Invitations Limit
    if (invitationsToCreate.length > 0 && effectiveCompanyId) {
      const { assertCanSendInvitations } = require("../plan");
      await assertCanSendInvitations(effectiveCompanyId, invitationsToCreate.length, prisma);
    }

    // 7. Parallel Batch Insertion (Chunks of 25)
    const CHUNK_SIZE = 25;
    for (let i = 0; i < invitationsToCreate.length; i += CHUNK_SIZE) {
      const chunk = invitationsToCreate.slice(i, i + CHUNK_SIZE);
      const createdBatch = await Promise.allSettled(
        chunk.map(async (item) => {
          const inv = await attemptRepository.createInvitation(item.invitationData);
          return {
            ...item,
            invitation: inv,
          };
        })
      );

      for (let j = 0; j < createdBatch.length; j++) {
        const res = createdBatch[j];
        const item = chunk[j];

        if (res.status === "fulfilled") {
          const inv = res.value.invitation;
          activeInvitationByCandidateId.set(item.resolvedCandidateId, inv);

          results.push({
            candidateId: item.candidateId,
            status: BULK_INVITATION_RESULT_STATUS.CREATED,
            invitationId: inv.id,
            email: item.candidate.email,
          });

          emailJobs.push({
            invitationId: inv.id,
            candidateId: item.candidateId,
            email: item.candidate.email,
            rawToken: item.rawToken,
            assessmentId,
            expiresAt: inv.expiresAt,
          });
        } else {
          const error = res.reason;
          const isDuplicate =
            error?.code === "P2002" ||
            error?.code === INVITATION_ERROR_CODES.DUPLICATE_INVITATION;

          results.push({
            candidateId: item.candidateId,
            status: isDuplicate
              ? BULK_INVITATION_RESULT_STATUS.DUPLICATE
              : BULK_INVITATION_RESULT_STATUS.FAILED,
            code: isDuplicate
              ? INVITATION_ERROR_CODES.DUPLICATE_INVITATION
              : error?.code || "INVITATION_CREATION_FAILED",
            message: isDuplicate
              ? "An active invitation already exists."
              : "Invitation could not be created.",
          });
        }
      }
    }

    const summary = {
      total: uniqueCandidateIds.length,
      created: results.filter(
        (item) => item.status === BULK_INVITATION_RESULT_STATUS.CREATED
      ).length,
      duplicate: results.filter(
        (item) => item.status === BULK_INVITATION_RESULT_STATUS.DUPLICATE
      ).length,
      failed: results.filter(
        (item) => item.status === BULK_INVITATION_RESULT_STATUS.FAILED
      ).length,
    };

    // 8. Background Non-blocking Email Dispatch with Parallel Batches (Sub-second API response)
    if (emailJobs.length > 0) {
      global.setImmediate(async () => {
        try {
          let bulkCompany = null;
          if (assessment?.companyId) {
            try {
              bulkCompany = await prisma.company.findUnique({
                where: { id: assessment.companyId },
                select: {
                  id: true,
                  name: true,
                  slug: true,
                  logoUrl: true,
                  brandColor: true,
                  brandTagline: true,
                  showPoweredByHireQuest: true,
                  customDomain: true,
                  customDomainVerified: true,
                },
              });
            } catch (_) {}
          }
          if (!bulkCompany && (invitedByUserId || assessment?.createdById)) {
            try {
              const creatorId = invitedByUserId || assessment.createdById;
              const memberships = await prisma.companyMember.findMany({
                where: { userId: creatorId },
                select: {
                  company: {
                    select: {
                      id: true,
                      name: true,
                      slug: true,
                      logoUrl: true,
                      brandColor: true,
                      brandTagline: true,
                      showPoweredByHireQuest: true,
                      customDomain: true,
                      customDomainVerified: true,
                    },
                  },
                },
                take: 1,
              });
              if (memberships[0]?.company) {
                bulkCompany = memberships[0].company;
              }
            } catch (_) {}
          }

          const sendSingleEmail = async (job) => {
            try {
              const testLink = buildCompanyTenantUrl(bulkCompany, "/take-test", { token: job.rawToken });
              const candidateObj = candidateMap.get(job.candidateId) || {};
              const candidateName = (candidateObj.name || "Candidate").trim();

              const emailContent = buildInvitationEmail({
                candidateName,
                assessmentTitle: assessment.title,
                testLink,
                expiresAt: job.expiresAt,
                companyName: bulkCompany?.name || effectiveBulkCompanyName,
                company: bulkCompany,
              });

              await sendEmail({
                to: job.email,
                subject: emailContent.subject,
                text: emailContent.text,
                html: emailContent.html,
              });

              await attemptRepository.updateInvitationStatus(job.invitationId, "SENT");
            } catch (err) {
              console.error(`Failed to send bulk invitation email to ${job.email}:`, err.message);
            }
          };

          const EMAIL_BATCH_SIZE = 5;
          for (let i = 0; i < emailJobs.length; i += EMAIL_BATCH_SIZE) {
            const batch = emailJobs.slice(i, i + EMAIL_BATCH_SIZE);
            await Promise.allSettled(batch.map(sendSingleEmail));
          }
        } catch (dispatchErr) {
          console.error("Background bulk invitation email dispatch error:", dispatchErr.message);
        }
      });
    }

    this.clearCandidatesCache();

    return {
      summary,
      results,
      emailJobs,
    };
  }

  /**
   * Find & Validate Candidate Invitation By Raw Magic Token
   */
  async findInvitationByRawToken(rawToken, tx, options = {}) {
    const { rejectUsed = true } = options;
    if (typeof rawToken !== "string" || rawToken.trim().length === 0) {
      throw new BadRequestError(
        "Invalid invitation token.",
        INVITATION_ERROR_CODES.INVALID_TOKEN
      );
    }

    const tokenHash = attemptMapper.hashInvitationToken(rawToken.trim());

    const invitation = await attemptRepository.findInvitationByTokenHash(
      tokenHash,
      tx,
      options
    );

    if (!invitation) {
      throw new NotFoundError(
        "Invitation not found.",
        INVITATION_ERROR_CODES.INVITATION_NOT_FOUND
      );
    }

    if (rejectUsed && invitation.expiresAt <= new Date()) {
      throw new ConflictError(
        "Invitation token has expired.",
        INVITATION_ERROR_CODES.TOKEN_EXPIRED
      );
    }

    if (rejectUsed && (invitation.status === "COMPLETED" || invitation.status === "EXPIRED")) {
      throw new ConflictError(
        "Invitation token is no longer valid.",
        INVITATION_ERROR_CODES.TOKEN_ALREADY_USED
      );
    }

    if (invitation.assessment && !options.lean) {
      await this.enrichAssessmentWithCompanyGameConfig(invitation.assessment);
    }

    return invitation;
  }

  /**
   * Validate Assessment Availability
   */
  validateAssessmentAvailability(assessment, now = new Date()) {
    if (!assessment) {
      throw new NotFoundError(
        "Assessment not found.",
        ATTEMPT_ERRORS.ASSESSMENT_NOT_FOUND
      );
    }

    if (assessment.isQuarantined) {
      throw new ConflictError(
        "Assessment is temporarily unavailable under administrative review.",
        "ASSESSMENT_QUARANTINED"
      );
    }

    if (assessment.status !== "ACTIVE" && assessment.status !== "PUBLISHED") {
      throw new ConflictError(
        "Assessment is not currently active.",
        ATTEMPT_ERRORS.ASSESSMENT_NOT_ACTIVE
      );
    }

    if (assessment.startsAt && now < new Date(assessment.startsAt)) {
      throw new ConflictError(
        "Assessment has not started yet.",
        ATTEMPT_ERRORS.ASSESSMENT_NOT_AVAILABLE
      );
    }

    if (assessment.endsAt && now > new Date(assessment.endsAt)) {
      throw new ConflictError(
        "Assessment availability period has ended.",
        ATTEMPT_ERRORS.ASSESSMENT_NOT_AVAILABLE
      );
    }
  }

  /**
   * Calculate Effective Expiry Date
   */
  calculateExpiresAt({ startedAt, durationMinutes, endsAt }) {
    const validStartedAt = startedAt instanceof Date ? startedAt : new Date(startedAt || Date.now());
    const validDuration = Number(durationMinutes) > 0 ? Number(durationMinutes) : 60;
    const durationExpiry = addMinutes(validStartedAt, validDuration);

    if (endsAt) {
      const endsAtDate = new Date(endsAt);
      if (!isNaN(endsAtDate.getTime()) && endsAtDate > validStartedAt && endsAtDate < durationExpiry) {
        return endsAtDate;
      }
    }

    return durationExpiry;
  }

  /**
   * Extract Questions Array from Assessment Record
   */
  getAssessmentQuestions(assessment) {
    const questions = assessment.questions || [];
    if (!Array.isArray(questions) || questions.length === 0) {
      if (Array.isArray(assessment?.games) && assessment.games.length > 0) {
        return [];
      }
      throw new ConflictError(
        "Assessment does not contain any assigned questions.",
        ATTEMPT_ERRORS.INVALID_REQUEST
      );
    }
    return questions;
  }

  /**
   * Calculate Server-Generated Attempt Number
   */
  async calculateAttemptNumber({ assessmentId, candidateId }, tx) {
    const latestAttempt = await attemptRepository.findLatestAttempt(
      { assessmentId, candidateId },
      tx
    );

    if (!latestAttempt) {
      return 1;
    }

    if (
      Number.isInteger(latestAttempt.attemptNumber) &&
      latestAttempt.attemptNumber >= 1
    ) {
      return latestAttempt.attemptNumber + 1;
    }

    const count = await attemptRepository.countAttempts(
      { assessmentId, candidateId },
      tx
    );

    return Math.max(1, (Number.isInteger(count) ? count : 0) + 1);
  }

  /**
   * Check & Validate Maximum Attempts Limit
   */
  async validateMaximumAttempts({ assessment, assessmentId, candidateId }, tx) {
    const attemptCount = await attemptRepository.countAttempts(
      { assessmentId, candidateId },
      tx
    );

    if (attemptCount >= assessment.maxAttempts) {
      throw new ConflictError(
        "Maximum assessment attempts reached.",
        ATTEMPT_ERRORS.MAX_ATTEMPTS_REACHED
      );
    }

    return attemptCount;
  }

  /**
   * Ensure No Active Attempt Exists
   */
  async ensureNoActiveAttempt({ assessmentId, candidateId }, tx) {
    const activeAttempt = await attemptRepository.findActiveAttempt(
      { assessmentId, candidateId },
      tx
    );

    if (activeAttempt) {
      throw new ConflictError(
        "An active assessment attempt already exists.",
        ATTEMPT_ERRORS.ACTIVE_ATTEMPT_EXISTS
      );
    }
  }

  /**
   * Start New Assessment Attempt
   */
  async startAttempt({ assessmentId, candidateId }) {
    if (!assessmentId) {
      throw new BadRequestError(
        "Assessment ID is required.",
        ATTEMPT_ERRORS.ASSESSMENT_NOT_FOUND
      );
    }

    if (!candidateId) {
      throw new UnauthorizedError(
        "Candidate identity is required.",
        ATTEMPT_ERRORS.OWNERSHIP_REQUIRED
      );
    }

    return runTransaction(async (tx) => {
      const now = new Date();

      // 1. Load Assessment
      const assessment = await assessmentRepository.findById(
        assessmentId,
        { includeDeleted: false, detailed: true },
        tx
      );

      // 2. Validate Assessment Availability
      this.validateAssessmentAvailability(assessment, now);

      // 3. Validate Assessment Questions Configuration
      const assessmentQuestions = this.getAssessmentQuestions(assessment);

      // 4. Ensure No Active IN_PROGRESS Attempt Exists
      await this.ensureNoActiveAttempt({ assessmentId, candidateId }, tx);

      // 5. Validate Maximum Attempts Limit
      await this.validateMaximumAttempts({ assessment, assessmentId, candidateId }, tx);

      // 6. Calculate Attempt Number
      const attemptNumber = await this.calculateAttemptNumber({ assessmentId, candidateId }, tx);

      // 7. Calculate Expiry Date
      const startedAt = now;
      const expiresAt = this.calculateExpiresAt({
        startedAt,
        durationMinutes: assessment.durationMinutes,
        endsAt: assessment.endsAt,
      });

      // 8. Map Persistence Attempt Payload
      const attemptData = attemptMapper.toCreateEntity({
        assessmentId,
        candidateId,
        attemptNumber,
        startedAt,
        expiresAt,
        companyId: assessment.companyId || null,
      });

      // 9. Persist AssessmentAttempt Record
      const attempt = await attemptRepository.createAttempt(attemptData, tx);

      // 10. Create Immutable Question Snapshot Records
      const attemptQuestionData = attemptMapper.createQuestionSnapshot(
        assessmentQuestions,
        attempt.id
      );

      const hasQuestions = Array.isArray(attemptQuestionData) && attemptQuestionData.length > 0;
      const hasGames = Array.isArray(assessment.games) && assessment.games.length > 0;

      if (!hasQuestions && !hasGames) {
        throw new ConflictError(
          "Assessment cannot be started without questions or games.",
          ATTEMPT_ERRORS.INVALID_REQUEST
        );
      }

      if (hasQuestions) {
        await attemptRepository.createAttemptQuestions(attemptQuestionData, tx);
      }

      // 11. Retrieve Final Created Attempt Record
      const createdAttempt = await attemptRepository.findById(
        attempt.id,
        { includeQuestions: true },
        tx
      );

      if (!createdAttempt) {
        throw new NotFoundError(
          "Created assessment attempt could not be retrieved.",
          ATTEMPT_ERRORS.NOT_FOUND
        );
      }

      return createdAttempt;
    });
  }

  /**
   * ============================================================
   * Start Attempt By Invitation Token (Passwordless Entry Point)
   * ============================================================
   * 1. Validate rawToken & find invitation
   * 2. Verify invitation expiry & non-terminal status
   * 3. Update invitation status to OPENED if PENDING/SENT
   * 4. Resolve candidateId & assessmentId from invitation
   * 5. Check if active attempt exists (idempotent entry on refresh)
   * 6. Otherwise start new attempt & snapshot questions
   * ============================================================
   */
  async startAttemptByToken({ token, candidateSession, verificationPhoto = null, photoCapturedAt = null }) {
    if (!candidateSession && (typeof token !== "string" || !token.trim())) {
      throw new BadRequestError(
        "Candidate verification session or invitation token is required.",
        INVITATION_ERROR_CODES.INVALID_TOKEN
      );
    }

    const normalizedToken = typeof token === "string" && token.trim() ? token.trim() : null;
    const tokenHash = normalizedToken ? attemptMapper.hashInvitationToken(normalizedToken) : null;

    const startedAttempt = await runTransaction(async (tx) => {
      const now = new Date();

      // 1. Find invitation using candidateSession or tokenHash
      let invitation = null;
      if (tokenHash) {
        invitation = await attemptRepository.findInvitationByTokenHash(tokenHash, tx);
      }
      if (!invitation && candidateSession?.candidateAssessmentId) {
        invitation = await attemptRepository.findInvitationById(candidateSession.candidateAssessmentId, tx);
      }
      if (!invitation && candidateSession?.candidateId && candidateSession?.assessmentId) {
        invitation = await attemptRepository.findInvitationByCandidateAndAssessment(
          {
            candidateId: candidateSession.candidateId,
            assessmentId: candidateSession.assessmentId,
          },
          tx
        );
      }

      if (!invitation) {
        throw new NotFoundError(
          "Invitation not found.",
          INVITATION_ERROR_CODES.INVITATION_NOT_FOUND
        );
      }

      // Enforce hiring company's subscription status before starting assessment
      const targetCompanyId = invitation.companyId || invitation.assessment?.companyId;
      if (targetCompanyId) {
        const { checkCompanyPlanStatus } = require("../plan");
        const company = await tx.company.findUnique({
          where: { id: targetCompanyId },
          select: {
            id: true,
            plan: true,
            planStatus: true,
            planExpiresAt: true,
            status: true,
          },
        });

        if (company) {
          if (company.status === "SUSPENDED") {
            throw new ConflictError(
              "The hiring organization's workspace is currently suspended. Please contact the hiring team.",
              "COMPANY_SUSPENDED"
            );
          }
          const planCheck = await checkCompanyPlanStatus(company, tx);
          if (planCheck.isExpired) {
            throw new ConflictError(
              "The hiring organization's subscription has expired. This assessment is temporarily unavailable. Please contact the hiring team.",
              "PLAN_EXPIRED"
            );
          }
        }
      }

      // Lock invitation & candidate assessment row for concurrent start requests (safely guarded)
      if (typeof attemptRepository.lockInvitationRow === "function") {
        await attemptRepository.lockInvitationRow(invitation.id, tx);
      }
      if (typeof attemptRepository.lockCandidateAssessment === "function") {
        await attemptRepository.lockCandidateAssessment(
          {
            candidateId: invitation.candidateId,
            assessmentId: invitation.assessmentId,
            candidateAssessmentId: invitation.id,
          },
          tx
        );
      }

      // 2. Validate invitation expiry
      if (invitation.expiresAt <= now) {
        await attemptRepository.markInvitationExpired(invitation.id, tx);
        throw new ConflictError(
          "Invitation token has expired.",
          INVITATION_ERROR_CODES.TOKEN_EXPIRED
        );
      }

      // 3. Validate invitation status
      if (invitation.status === "COMPLETED") {
        throw new ConflictError(
          "This invitation has already been completed.",
          INVITATION_ERROR_CODES.TOKEN_ALREADY_USED
        );
      }

      if (invitation.status === "EXPIRED") {
        throw new ConflictError(
          "Invitation token has expired.",
          INVITATION_ERROR_CODES.TOKEN_EXPIRED
        );
      }

      if (
        invitation.status !== "PENDING" &&
        invitation.status !== "SENT" &&
        invitation.status !== "OPENED"
      ) {
        throw new ConflictError(
          "Invitation token is not usable.",
          INVITATION_ERROR_CODES.INVALID_TOKEN
        );
      }

      // 4. Verify candidate
      const candidate = invitation.candidate;
      if (!candidate) {
        throw new ForbiddenError(
          "Invitation does not belong to a valid candidate.",
          INVITATION_ERROR_CODES.CANDIDATE_NOT_FOUND
        );
      }

      // 5. Verify assessment availability
      const assessment = invitation.assessment;
      this.validateAssessmentAvailability(assessment, now);

      // 6. Get assessment questions
      const assessmentQuestions = this.getAssessmentQuestions(assessment);

      // 7. Check existing active attempt
      const existingActiveAttempt = await attemptRepository.findActiveAttempt(
        {
          assessmentId: assessment.id,
          candidateId: candidate.id,
        },
        tx
      );

      if (existingActiveAttempt) {
        if (verificationPhoto && candidate?.id) {
          try {
            const freshCand = await tx.candidateProfile.findUnique({
              where: { id: candidate.id },
              select: { metadata: true },
            });
            const existingMeta =
              freshCand?.metadata && typeof freshCand.metadata === "object"
                ? freshCand.metadata
                : typeof candidate.metadata === "object" && candidate.metadata
                ? candidate.metadata
                : {};
            const companyId = assessment.companyId || null;
            const companyVerificationPhotos = {
              ...(existingMeta.companyVerificationPhotos || {}),
            };
            if (companyId) {
              companyVerificationPhotos[companyId] = {
                photo: verificationPhoto,
                capturedAt: photoCapturedAt || now.toISOString(),
              };
            }
            const updatedMeta = {
              ...existingMeta,
              verificationPhoto,
              photoCapturedAt: photoCapturedAt || now.toISOString(),
              companyVerificationPhotos,
            };
            await tx.candidateProfile.update({
              where: { id: candidate.id },
              data: { metadata: updatedMeta },
            });
            candidate.metadata = updatedMeta;
          } catch (e) {
            logger.warn("Notice updating candidate metadata photo on resume:", e?.message);
          }
        }
        const fullAttempt = await attemptRepository.findById(
          existingActiveAttempt.id,
          { includeQuestions: true },
          tx
        );
        if (fullAttempt) {
          return fullAttempt;
        }
        return existingActiveAttempt;
      }

      // 8. Check maximum attempts
      await this.validateMaximumAttempts(
        {
          assessment,
          assessmentId: assessment.id,
          candidateId: candidate.id,
        },
        tx
      );

      // 9. Calculate attempt number
      const attemptNumber = await this.calculateAttemptNumber(
        {
          assessmentId: assessment.id,
          candidateId: candidate.id,
        },
        tx
      );

      // 10. Calculate timing
      const startedAt = now;
      const expiresAt = this.calculateExpiresAt({
        startedAt,
        durationMinutes: assessment.durationMinutes,
        endsAt: assessment.endsAt,
      });

      // 11. Map attempt
      const attemptData = attemptMapper.toCreateEntity({
        assessmentId: assessment.id,
        candidateId: candidate.id,
        attemptNumber,
        startedAt,
        expiresAt,
        companyId: assessment.companyId || null,
      });

      // 11b. Persist candidate verification photo if provided
      if (verificationPhoto && candidate?.id) {
        try {
          const freshCand = await tx.candidateProfile.findUnique({
            where: { id: candidate.id },
            select: { metadata: true },
          });
          const existingMeta =
            freshCand?.metadata && typeof freshCand.metadata === "object"
              ? freshCand.metadata
              : typeof candidate.metadata === "object" && candidate.metadata
              ? candidate.metadata
              : {};
          const companyId = assessment.companyId || null;
          const companyVerificationPhotos = {
            ...(existingMeta.companyVerificationPhotos || {}),
          };
          if (companyId) {
            companyVerificationPhotos[companyId] = {
              photo: verificationPhoto,
              capturedAt: photoCapturedAt || now.toISOString(),
            };
          }
          const updatedMeta = {
            ...existingMeta,
            verificationPhoto,
            photoCapturedAt: photoCapturedAt || now.toISOString(),
            companyVerificationPhotos,
          };
          await tx.candidateProfile.update({
            where: { id: candidate.id },
            data: { metadata: updatedMeta },
          });
          candidate.metadata = updatedMeta;
        } catch (photoErr) {
          logger.warn("Notice persisting verification photo on candidate profile:", photoErr?.message);
        }
      }

      // 12. Create AssessmentAttempt
      const attempt = await attemptRepository.createAttempt(attemptData, tx);

      // 13. Create immutable question snapshot
      const attemptQuestionData = attemptMapper.createQuestionSnapshot(
        assessmentQuestions,
        attempt.id
      );

      const hasQuestions = Array.isArray(attemptQuestionData) && attemptQuestionData.length > 0;
      const hasGames = Array.isArray(assessment.games) && assessment.games.length > 0;

      if (!hasQuestions && !hasGames) {
        throw new ConflictError(
          "Assessment cannot be started without questions or games.",
          "ASSESSMENT_HAS_NO_QUESTIONS"
        );
      }

      if (hasQuestions) {
        await attemptRepository.createAttemptQuestions(attemptQuestionData, tx);
      }

      // Record Attempt Audit Event in same transaction
      await attemptAuditService.recordAttemptAudit({
        event: "ATTEMPT_STARTED",
        attemptId: attempt.id,
        candidateId: attempt.candidateId,
        assessmentId: attempt.assessmentId,
        metadata: {
          attemptNumber: attempt.attemptNumber,
        },
        tx,
      });

      attemptMetrics.recordAttemptStarted();

      // 14. Atomically consume invitation
      const opened = await attemptRepository.markInvitationOpenedIfUsable(
        invitation.id,
        now,
        tx
      );

      if (!opened && invitation.status !== "OPENED") {
        throw new ConflictError(
          "Invitation could not be consumed.",
          INVITATION_ERROR_CODES.INVALID_TOKEN
        );
      }

      // 15. Construct final candidate-safe attempt in memory (eliminates redundant post-creation DB re-fetch)
      const createdAttempt = {
        ...attempt,
        assessment: invitation.assessment,
        attemptQuestions: attemptQuestionData,
        questions: attemptQuestionData,
      };

      attemptFailureService.beforeStartCommit();

      return createdAttempt;
    });

    const explicitCompanyId =
      startedAttempt?.assessment?.createdBy?.companyMembers?.[0]?.company?.id ||
      startedAttempt?.candidate?.company?.id ||
      null;

    if (startedAttempt?.assessment) {
      await this.enrichAssessmentWithCompanyGameConfig(startedAttempt.assessment, explicitCompanyId);
    }

    this.clearCandidatesCache();

    return startedAttempt;
  }

  /**
   * ------------------------------------------------------------
   * Get Current Attempt By Invitation Token
   * ------------------------------------------------------------
   * Resumes candidate's active IN_PROGRESS attempt safely.
   * candidateId, assessmentId are resolved from the valid token.
   * ------------------------------------------------------------
   */
  async getCurrentAttemptByToken({ token }) {
    // 1. Validate token
    if (typeof token !== "string" || !token.trim()) {
      throw new BadRequestError(
        "Invitation token is required.",
        INVITATION_ERROR_CODES.INVALID_TOKEN
      );
    }

    const normalizedToken = token.trim();

    // 2. Hash raw token
    const tokenHash = attemptMapper.hashInvitationToken(normalizedToken);

    // 3. Find invitation
    const invitation = await attemptRepository.findInvitationByTokenHash(tokenHash);

    if (!invitation) {
      throw new NotFoundError(
        "Invitation not found.",
        INVITATION_ERROR_CODES.INVITATION_NOT_FOUND
      );
    }

    const now = new Date();

    // 4. Validate invitation expiry
    if (invitation.expiresAt <= now) {
      try {
        await attemptRepository.markInvitationExpired(invitation.id);
      } catch (_error) {
        // Silent catch for best-effort status update
      }

      throw new ConflictError(
        "Invitation token has expired.",
        INVITATION_ERROR_CODES.TOKEN_EXPIRED
      );
    }

    // 5. Validate invitation state
    if (invitation.status === "EXPIRED") {
      throw new ConflictError(
        "Invitation token has expired.",
        INVITATION_ERROR_CODES.TOKEN_EXPIRED
      );
    }

    if (invitation.status === "COMPLETED") {
      throw new ConflictError(
        "This invitation has already been completed.",
        INVITATION_ERROR_CODES.TOKEN_ALREADY_USED
      );
    }

    // 6. Candidate validation
    const candidate = invitation.candidate;

    if (!candidate) {
      throw new NotFoundError(
        "Candidate could not be resolved.",
        INVITATION_ERROR_CODES.CANDIDATE_NOT_FOUND
      );
    }

    if (candidate.role !== "CANDIDATE") {
      throw new ForbiddenError(
        "Invitation does not belong to a candidate.",
        INVITATION_ERROR_CODES.CANDIDATE_NOT_FOUND
      );
    }

    if (candidate.status !== "ACTIVE") {
      throw new ForbiddenError(
        "Candidate account is inactive.",
        "CANDIDATE_INACTIVE"
      );
    }

    // 7. Assessment validation
    if (!invitation.assessment) {
      throw new NotFoundError(
        "Assessment could not be resolved.",
        INVITATION_ERROR_CODES.ASSESSMENT_NOT_FOUND
      );
    }

    // 8. Find IN_PROGRESS attempt
    const attempt = await attemptRepository.findCurrentAttempt({
      assessmentId: invitation.assessmentId,
      candidateId: candidate.id,
    });

    // 9. No active attempt
    if (!attempt) {
      throw new NotFoundError(
        "No active assessment attempt found.",
        ATTEMPT_ERRORS.NOT_FOUND
      );
    }

    // 10. Attempt expiry
    if (attempt.expiresAt <= now) {
      await attemptRepository.expireAttemptIfActive(attempt.id, now);

      throw new ConflictError(
        "Assessment attempt has expired.",
        ATTEMPT_ERRORS.ATTEMPT_EXPIRED
      );
    }

    // 11. Defensive status check
    if (attempt.status !== "IN_PROGRESS") {
      throw new ConflictError(
        "Assessment attempt is not active.",
        ATTEMPT_ERRORS.INVALID_STATE
      );
    }

    // 12. Candidate-safe response
    return attempt;
  }

  /**
   * ------------------------------------------------------------
   * Normalize Option IDs Array
   * ------------------------------------------------------------
   */
  normalizeOptionIds(ids) {
    if (!Array.isArray(ids)) {
      return [];
    }

    return [
      ...new Set(
        ids
          .filter((id) => typeof id === "string")
          .map((id) => id.trim())
          .filter(Boolean)
      ),
    ].sort();
  }

  /**
   * ------------------------------------------------------------
   * Compare Option Sets Equality
   * ------------------------------------------------------------
   */
  areOptionSetsEqual(submitted, correct) {
    const submittedIds = this.normalizeOptionIds(submitted);
    const correctIds = this.normalizeOptionIds(correct);

    if (submittedIds.length !== correctIds.length) {
      return false;
    }

    return submittedIds.every(
      (id, index) => id === correctIds[index]
    );
  }

  /**
   * ------------------------------------------------------------
   * Evaluate Objective Question
   * ------------------------------------------------------------
   */
  evaluateObjectiveQuestion({ question, answer }) {
    if (!answer) {
      return {
        status: ATTEMPT_EVALUATION_STATUS.UNANSWERED,
        isCorrect: false,
      };
    }

    const selected = this.normalizeOptionIds(answer.selectedOptionIds);

    if (selected.length === 0) {
      return {
        status: ATTEMPT_EVALUATION_STATUS.UNANSWERED,
        isCorrect: false,
      };
    }

    const correctOptionIds = (question.options || [])
      .filter((option) => option.isCorrect === true)
      .map((option) => option.id);

    const isCorrect = this.areOptionSetsEqual(selected, correctOptionIds);

    return {
      status: isCorrect
        ? ATTEMPT_EVALUATION_STATUS.CORRECT
        : ATTEMPT_EVALUATION_STATUS.INCORRECT,
      isCorrect,
    };
  }

  /**
   * ------------------------------------------------------------
   * Evaluate Attempt Question with Marks & Penalties
   * ------------------------------------------------------------
   */
  evaluateAttemptQuestion({ attemptQuestion }) {
    const answer = attemptQuestion?.answers?.[0];
    const question = attemptQuestion?.question || attemptQuestion?.questionSnapshot || {};
    const effectiveQuestion = {
      ...question,
      options:
        Array.isArray(question?.options) && question.options.length > 0
          ? question.options
          : Array.isArray(attemptQuestion?.questionSnapshot?.options)
          ? attemptQuestion.questionSnapshot.options
          : question?.options || [],
    };
    const qType = effectiveQuestion?.type || attemptQuestion?.type || "SINGLE_CHOICE";

    /**
     * Objective questions.
     */
    if (
      qType === "SINGLE_CHOICE" ||
      qType === "MULTIPLE_CHOICE" ||
      qType === "TRUE_FALSE"
    ) {
      const result = this.evaluateObjectiveQuestion({
        question: effectiveQuestion,
        answer,
      });

      if (result.status === ATTEMPT_EVALUATION_STATUS.CORRECT) {
        return {
          ...result,
          positiveMarks: Number(attemptQuestion.marks || 0),
          negativeMarks: 0,
        };
      }

      if (result.status === ATTEMPT_EVALUATION_STATUS.INCORRECT) {
        return {
          ...result,
          positiveMarks: 0,
          negativeMarks: Number(attemptQuestion.negativeMarks || 0),
        };
      }

      return {
        ...result,
        positiveMarks: 0,
        negativeMarks: 0,
      };
    }

    /**
     * Subjective questions cannot be automatically
     * evaluated by this objective engine.
     */
    if (
      qType === "SHORT_ANSWER" ||
      qType === "CODING" ||
      qType === "SQL" ||
      qType === "PUZZLE"
    ) {
      if (
        answer &&
        typeof answer.answerText === "string" &&
        answer.answerText.trim().length > 0
      ) {
        return {
          status: ATTEMPT_EVALUATION_STATUS.UNANSWERED,
          positiveMarks: 0,
          negativeMarks: 0,
          requiresManualEvaluation: true,
        };
      }

      return {
        status: ATTEMPT_EVALUATION_STATUS.UNANSWERED,
        positiveMarks: 0,
        negativeMarks: 0,
        requiresManualEvaluation: true,
      };
    }

    throw new AppError(
      "Unsupported question type encountered during evaluation.",
      { statusCode: 500, code: ATTEMPT_SUBMIT_ERROR_CODES.EVALUATION_FAILED }
    );
  }

  /**
   * ------------------------------------------------------------
   * Calculate Aggregate Attempt Score
   * ------------------------------------------------------------
   * Calculates total positive marks, negative marks penalty,
   * net final score (floored at 0 minimum), and question count breakdown.
   * ------------------------------------------------------------
   */
  calculateAttemptScore(evaluations) {
    let positiveMarks = 0;
    let negativeMarks = 0;

    let correctCount = 0;
    let incorrectCount = 0;
    let unansweredCount = 0;

    for (const evaluation of evaluations) {
      positiveMarks += evaluation.positiveMarks;
      negativeMarks += evaluation.negativeMarks;

      if (evaluation.status === ATTEMPT_EVALUATION_STATUS.CORRECT) {
        correctCount += 1;
      }

      if (evaluation.status === ATTEMPT_EVALUATION_STATUS.INCORRECT) {
        incorrectCount += 1;
      }

      if (evaluation.status === ATTEMPT_EVALUATION_STATUS.UNANSWERED) {
        unansweredCount += 1;
      }
    }

    const rawScore = positiveMarks - negativeMarks;
    const finalScore = Math.max(0, rawScore);

    return {
      positiveMarks,
      negativeMarks,
      finalScore,
      correctCount,
      incorrectCount,
      unansweredCount,
    };
  }

  /**
   * ------------------------------------------------------------
   * Calculate Percentage & Pass/Fail Status
   * ------------------------------------------------------------
   * Calculates normalized percentage against assessment maximum score
   * and evaluates pass/fail status against passing score.
   * ------------------------------------------------------------
   */
  calculateAttemptResult({ finalScore, passingScore, maximumScore }) {
    const rawPercentage = maximumScore > 0 ? (finalScore / maximumScore) * 100 : 0;
    const percentage = Number(Math.min(100, Math.max(0, rawPercentage)).toFixed(2));
    const passed = finalScore >= passingScore;

    return {
      percentage,
      passed,
    };
  }

  /**
   * ------------------------------------------------------------
   * Determine Pass / Fail Result Status
   * ------------------------------------------------------------
   */
  determineResult({ finalScore, passingScore }) {
    return finalScore >= Number(passingScore)
      ? ATTEMPT_RESULT_STATUS.PASSED
      : ATTEMPT_RESULT_STATUS.FAILED;
  }

  /**
   * ------------------------------------------------------------
   * Validate Selected Options Against Snapshot
   * ------------------------------------------------------------
   */
  validateSelectedOptions(selectedOptionIds, question) {
    const normalizedIds = attemptMapper.normalizeSelectedOptionIds(selectedOptionIds);
    const availableOptionIds = new Set(
      (question.options || []).map((option) => option.id)
    );

    for (const optionId of normalizedIds) {
      if (!availableOptionIds.has(optionId)) {
        throw new BadRequestError(
          "One or more selected options do not belong to this question.",
          ATTEMPT_ANSWER_ERROR_CODES.INVALID_OPTION
        );
      }
    }

    const count = normalizedIds.length;

    const qType = question?.type || "SINGLE_CHOICE";

    if (
      qType === "SINGLE_CHOICE" ||
      qType === "TRUE_FALSE"
    ) {
      if (count !== 1) {
        throw new BadRequestError(
          "This question requires exactly one selected option.",
          ATTEMPT_ANSWER_ERROR_CODES.INVALID_OPTION_COUNT
        );
      }
    }

    if (qType === "MULTIPLE_CHOICE") {
      if (count < 1) {
        throw new BadRequestError(
          "At least one option must be selected.",
          ATTEMPT_ANSWER_ERROR_CODES.INVALID_OPTION_COUNT
        );
      }
    }

    return normalizedIds;
  }

  /**
   * ------------------------------------------------------------
   * Validate Answer Text
   * ------------------------------------------------------------
   */
  validateAnswerText(answerText, question) {
    const normalized = attemptMapper.normalizeAnswerText(answerText);
    const qType = question?.type || "SHORT_ANSWER";

    const isSubjective =
      qType === "SHORT_ANSWER" ||
      qType === "CODING" ||
      qType === "SQL" ||
      qType === "PUZZLE";

    if (isSubjective) {
      if (!normalized) {
        throw new BadRequestError(
          "Answer text is required for this question.",
          ATTEMPT_ANSWER_ERROR_CODES.ANSWER_TEXT_REQUIRED
        );
      }

      return normalized;
    }

    if (normalized) {
      throw new BadRequestError(
        "Text answers are not allowed for this question.",
        ATTEMPT_ANSWER_ERROR_CODES.ANSWER_TEXT_NOT_ALLOWED
      );
    }

    return null;
  }

  /**
   * ============================================================
   * SAVE ANSWER BY INVITATION TOKEN (Autosave Engine)
   * ============================================================
   */
  async saveAnswerByToken({
    token,
    questionId,
    selectedOptionIds,
    answerText,
  }) {
    if (typeof token !== "string" || !token.trim()) {
      throw new BadRequestError(
        "Invitation token is required.",
        ATTEMPT_ANSWER_ERROR_CODES.INVITATION_INVALID
      );
    }

    if (!questionId || typeof questionId !== "string" || !questionId.trim()) {
      throw new BadRequestError(
        "Question ID is required.",
        ATTEMPT_ANSWER_ERROR_CODES.QUESTION_NOT_FOUND
      );
    }

    const normalizedToken = token.trim();
    const tokenHash = attemptMapper.hashInvitationToken(normalizedToken);

    const invitation = await attemptRepository.findInvitationByTokenHash(tokenHash);

    if (!invitation) {
      throw new NotFoundError(
        "Invitation is invalid.",
        ATTEMPT_ANSWER_ERROR_CODES.INVITATION_INVALID
      );
    }

    const now = new Date();

    if (invitation.expiresAt <= now) {
      throw new ConflictError(
        "Invitation has expired.",
        ATTEMPT_ANSWER_ERROR_CODES.ATTEMPT_EXPIRED
      );
    }

    if (!invitation.candidate || invitation.candidate.role !== "CANDIDATE") {
      throw new ForbiddenError(
        "Invalid candidate invitation.",
        ATTEMPT_ANSWER_ERROR_CODES.INVITATION_INVALID
      );
    }

    if (invitation.candidate.status !== "ACTIVE") {
      throw new ForbiddenError(
        "Candidate account is inactive.",
        "CANDIDATE_INACTIVE"
      );
    }

    return attemptRepository.transaction(async (tx) => {
      const attempt = await attemptRepository.findActiveAttemptForCandidate(
        {
          assessmentId: invitation.assessmentId,
          candidateId: invitation.candidate.id,
        },
        tx
      );

      if (!attempt) {
        throw new NotFoundError(
          "No active assessment attempt found.",
          ATTEMPT_ERRORS.NOT_FOUND
        );
      }

      if (attempt.status !== "IN_PROGRESS") {
        throw new ConflictError(
          "Assessment attempt is not active.",
          ATTEMPT_ANSWER_ERROR_CODES.ATTEMPT_NOT_ACTIVE
        );
      }

      if (attempt.expiresAt <= now) {
        await attemptRepository.expireAttemptIfActive(
          attempt.id,
          now,
          tx
        );

        throw new ConflictError(
          "Assessment attempt has expired.",
          ATTEMPT_ANSWER_ERROR_CODES.ATTEMPT_EXPIRED
        );
      }

      // Check if this is a game section autosave (e.g. Mahjong game result)
      const isGameSave =
        (typeof answerText === "string" && answerText.includes("GAME_RESULT")) ||
        String(questionId || "").toLowerCase().includes("game");

      if (isGameSave) {
        let gameScoreObj = { score: 100, completedAt: now.toISOString() };
        try {
          if (typeof answerText === "string" && answerText.startsWith("{")) {
            gameScoreObj = JSON.parse(answerText);
          }
        } catch { }

        const existingGameResults = typeof attempt.gameResults === "object" && attempt.gameResults ? { ...attempt.gameResults } : {};

        const targetKeys = [
          questionId,
          gameScoreObj?.sectionId,
          gameScoreObj?.gameId,
          gameScoreObj?.slug,
          gameScoreObj?.metrics?.gameId,
          gameScoreObj?.metrics?.slug,
        ].filter(Boolean);

        const isAlreadyCompleted = targetKeys.some((k) => Boolean(existingGameResults[k]));
        if (isAlreadyCompleted) {
          throw new ConflictError(
            "Game has already been completed for this assessment",
            "GAME_ALREADY_COMPLETED"
          );
        }

        existingGameResults[questionId] = gameScoreObj;

        const db = tx || prisma;
        const model = db.candidateAttempt || db.assessmentAttempt;
        if (model?.update) {
          await model.update({
            where: { id: attempt.id },
            data: { gameResults: existingGameResults },
          });
        }
        return { success: true, gameSaved: true, questionId };
      }

      const attemptQuestion = await attemptRepository.findAttemptQuestionForAnswer(
        {
          attemptId: attempt.id,
          questionId,
        },
        tx
      );

      if (!attemptQuestion) {
        return { success: true, saved: false, message: "Non-quiz section answer recorded." };
      }

      const question = attemptQuestion.question || attemptQuestion.questionSnapshot || {};

      let normalizedOptions = [];
      let normalizedText = null;

      if (Array.isArray(selectedOptionIds)) {
        normalizedOptions = this.validateSelectedOptions(
          selectedOptionIds,
          question
        );
      }

      if (typeof answerText === "string") {
        normalizedText = this.validateAnswerText(
          answerText,
          question
        );
      }

      const hasOptions = normalizedOptions.length > 0;
      const hasText = typeof normalizedText === "string" && normalizedText.length > 0;

      if (!hasOptions && !hasText) {
        throw new BadRequestError(
          "Answer cannot be empty.",
          ATTEMPT_ANSWER_ERROR_CODES.INVALID_ANSWER
        );
      }

      const answerData = attemptMapper.toAttemptAnswerEntity({
        attemptId: attempt.id,
        questionId: attemptQuestion.questionId,
        selectedOptionIds: hasOptions ? normalizedOptions : [],
        answerText: hasText ? normalizedText : null,
      });

      const answer = await attemptRepository.upsertAttemptAnswer(
        answerData,
        tx
      );

      return answer;
    });
  }

  async saveAnswer(payload) {
    return this.saveAnswerByToken(payload);
  }

  /**
   * ============================================================
   * SUBMIT ATTEMPT BY INVITATION TOKEN & EVALUATE ENGINE
   * ============================================================
   */
  async submitAttemptByToken({ token }) {
    if (typeof token !== "string" || !token.trim()) {
      throw new BadRequestError(
        "Invitation token is required.",
        ATTEMPT_SUBMIT_ERROR_CODES.INVITATION_NOT_FOUND
      );
    }

    const normalizedToken = token.trim();
    const tokenHash = attemptMapper.hashInvitationToken(normalizedToken);

    const submissionResult = await attemptRepository.transaction(async (tx) => {
      /**
       * ------------------------------------------------------
       * 1. Resolve invitation
       * ------------------------------------------------------
       */
      const invitation = await attemptRepository.findInvitationByTokenHash(
        tokenHash,
        tx
      );

      if (!invitation) {
        throw new NotFoundError(
          "Invitation not found.",
          ATTEMPT_SUBMIT_ERROR_CODES.INVITATION_NOT_FOUND
        );
      }

      // Enforce hiring company's subscription status before accepting submission
      const targetCompanyId = invitation.companyId || invitation.assessment?.companyId;
      if (targetCompanyId) {
        const { checkCompanyPlanStatus } = require("../plan");
        const company = await tx.company.findUnique({
          where: { id: targetCompanyId },
          select: {
            id: true,
            plan: true,
            planStatus: true,
            planExpiresAt: true,
            status: true,
          },
        });

        if (company) {
          if (company.status === "SUSPENDED") {
            throw new ConflictError(
              "The hiring organization's workspace is currently suspended. Please contact the hiring team.",
              "COMPANY_SUSPENDED"
            );
          }
          const planCheck = await checkCompanyPlanStatus(company, tx);
          if (planCheck.isExpired) {
            throw new ConflictError(
              "The hiring organization's subscription has expired. Submission is temporarily unavailable. Please contact the hiring team.",
              "PLAN_EXPIRED"
            );
          }
        }
      }

      const now = new Date();

      /**
       * ------------------------------------------------------
       * 2. Invitation expiry
       * ------------------------------------------------------
       */
      if (invitation.expiresAt <= now) {
        throw new ConflictError(
          "Invitation has expired.",
          ATTEMPT_SUBMIT_ERROR_CODES.INVITATION_EXPIRED
        );
      }

      /**
       * ------------------------------------------------------
       * 3. Candidate validation
       * ------------------------------------------------------
       */
      if (!invitation.candidate) {
        throw new NotFoundError(
          "Candidate could not be resolved.",
          ATTEMPT_SUBMIT_ERROR_CODES.CANDIDATE_NOT_FOUND
        );
      }

      if (invitation.candidate.role !== "CANDIDATE") {
        throw new ForbiddenError(
          "Invalid candidate invitation.",
          ATTEMPT_SUBMIT_ERROR_CODES.CANDIDATE_NOT_FOUND
        );
      }

      /**
       * ------------------------------------------------------
       * 4. Find current attempt
       * ------------------------------------------------------
       */
      const currentAttempt = await attemptRepository.findActiveAttemptForCandidate(
        {
          assessmentId: invitation.assessmentId,
          candidateId: invitation.candidate.id,
        },
        tx
      );

      if (!currentAttempt) {
        throw new NotFoundError(
          "No active assessment attempt found.",
          ATTEMPT_SUBMIT_ERROR_CODES.ATTEMPT_NOT_FOUND
        );
      }

      /**
       * ------------------------------------------------------
       * 5. Lock attempt
       * ------------------------------------------------------
       */
      const lockedAttempt = await attemptRepository.lockAttemptRow(
        currentAttempt.id,
        tx
      );

      if (!lockedAttempt) {
        throw new NotFoundError(
          "Assessment attempt could not be locked.",
          ATTEMPT_SUBMIT_ERROR_CODES.ATTEMPT_NOT_FOUND
        );
      }

      /**
       * ------------------------------------------------------
       * 6. Double-submit protection
       * ------------------------------------------------------
       */
      if (lockedAttempt.status === "SUBMITTED") {
        throw new ConflictError(
          "Assessment attempt has already been submitted.",
          ATTEMPT_SUBMIT_ERROR_CODES.ATTEMPT_ALREADY_SUBMITTED
        );
      }

      if (lockedAttempt.status !== "IN_PROGRESS") {
        throw new ConflictError(
          "Assessment attempt cannot be submitted in its current state.",
          ATTEMPT_SUBMIT_ERROR_CODES.ATTEMPT_NOT_SUBMITTABLE
        );
      }

      /**
       * ------------------------------------------------------
       * 7. Server-side expiry
       * ------------------------------------------------------
       */
      if (lockedAttempt.expiresAt <= now) {
        await attemptRepository.expireAttemptIfActive(
          lockedAttempt.id,
          now,
          tx
        );

        throw new ConflictError(
          "Assessment attempt has expired.",
          ATTEMPT_SUBMIT_ERROR_CODES.ATTEMPT_EXPIRED
        );
      }

      /**
       * ------------------------------------------------------
       * 8. Load complete immutable evaluation dataset
       * ------------------------------------------------------
       */
      const attempt = await attemptRepository.findAttemptForEvaluation(
        lockedAttempt.id,
        tx
      );

      if (!attempt) {
        throw new NotFoundError(
          "Assessment attempt could not be loaded.",
          ATTEMPT_SUBMIT_ERROR_CODES.ATTEMPT_NOT_FOUND
        );
      }

      /**
       * ------------------------------------------------------
       * 9. Evaluate every snapshot question
       * ------------------------------------------------------
       */
      const evaluations = attempt.questions.map((attemptQuestion) => ({
        attemptQuestion,
        ...this.evaluateAttemptQuestion({
          attemptQuestion,
        }),
      }));

      /**
       * ------------------------------------------------------
       * 10. Calculate score
       * ------------------------------------------------------
       */
      const score = this.calculateAttemptScore(evaluations);

      /**
       * ------------------------------------------------------
       * 11. Percentage
       * ------------------------------------------------------
       */
      const maximumScore = Number(attempt.assessment.maximumScore);

      const percentage =
        maximumScore > 0 ? (score.finalScore / maximumScore) * 100 : 0;

      const normalizedPercentage = Math.min(
        100,
        Math.max(0, percentage)
      );

      /**
       * ------------------------------------------------------
       * 12. Pass / Fail
       * ------------------------------------------------------
       */
      const result = this.determineResult({
        finalScore: score.finalScore,
        passingScore: attempt.assessment.passingScore,
      });

      /**
       * ------------------------------------------------------
       * 13. Persist answer evaluation
       * ------------------------------------------------------
       */
      for (const evaluation of evaluations) {
        await attemptRepository.persistAnswerEvaluation(
          {
            answerId: evaluation.attemptQuestion.answers?.[0]?.id,
            evaluationStatus: evaluation.status,
            marksAwarded:
              evaluation.positiveMarks - evaluation.negativeMarks,
            isCorrect: evaluation.isCorrect,
          },
          tx
        );
      }

      /**
       * ------------------------------------------------------
       * 14. Atomic final state transition
       * ------------------------------------------------------
       */
      const submitted = await attemptRepository.submitAttempt(
        {
          attemptId: attempt.id,
          score: score.finalScore,
          percentage: Number(normalizedPercentage.toFixed(2)),
          passed: result === ATTEMPT_RESULT_STATUS.PASSED,
          submittedAt: now,
        },
        tx
      );

      if (!submitted || (submitted.count !== undefined && submitted.count === 0)) {
        throw new ConflictError(
          "Assessment attempt was submitted by another request.",
          ATTEMPT_SUBMIT_ERROR_CODES.ATTEMPT_ALREADY_SUBMITTED
        );
      }

      /**
       * ------------------------------------------------------
       * 15. Mark invitation completed
       * ------------------------------------------------------
       */
      await attemptRepository.markInvitationCompleted(
        invitation.id,
        tx
      );

      /**
       * ------------------------------------------------------
       * 16. Return server-generated result
       * ------------------------------------------------------
       */
      return {
        attemptId: attempt.id,
        status: "SUBMITTED",
        submittedAt: now,
        positiveMarks: score.positiveMarks,
        negativeMarks: score.negativeMarks,
        finalScore: score.finalScore,
        maximumScore,
        percentage: Number(normalizedPercentage.toFixed(2)),
        passingScore: Number(attempt.assessment.passingScore),
        result,
        correctCount: score.correctCount,
        incorrectCount: score.incorrectCount,
        unansweredCount: score.unansweredCount,
        _notificationData: {
          candidateEmail: invitation.candidate?.email,
          candidateName: [invitation.candidate?.firstName, invitation.candidate?.lastName].filter(Boolean).join(" ") || "Candidate",
          assessmentTitle: invitation.assessment?.title || "Skill Assessment",
          company:
            invitation.assessment?.company ||
            invitation.assessment?.createdBy?.companyMembers?.[0]?.company ||
            null,
          companyName:
            invitation.assessment?.company?.name ||
            invitation.assessment?.createdBy?.companyMembers?.[0]?.company?.name ||
            null,
          companyId:
            invitation.assessment?.companyId ||
            invitation.assessment?.company?.id ||
            null,
        },
      };
    });

    this.clearCandidatesCache();

    // Async Non-blocking Candidate Confirmation Email Dispatch (Strict Tenant Isolation)
    if (submissionResult?._notificationData?.candidateEmail) {
      const {
        candidateEmail,
        candidateName,
        assessmentTitle,
        company: initialCompany,
        companyName: initialCompanyName,
        companyId,
      } = submissionResult._notificationData;

      global.setImmediate(async () => {
        try {
          let company = initialCompany;
          let companyName = initialCompanyName;

          if (!company && companyId) {
            try {
              const { prisma } = require("../../config/prisma");
              company = await prisma.company.findUnique({
                where: { id: companyId },
                select: {
                  id: true,
                  name: true,
                  logoUrl: true,
                  slug: true,
                  brandColor: true,
                  accentColor: true,
                  faviconUrl: true,
                  brandTagline: true,
                  showPoweredByHireQuest: true,
                },
              });
              if (company?.name) companyName = company.name;
            } catch (_) {}
          }

          const effectiveCompanyName = companyName || company?.name || "HireQuest";
          const emailContent = buildAssessmentSubmissionEmail({
            candidateName,
            assessmentTitle,
            companyName: effectiveCompanyName,
            company,
          });

          await sendEmail({
            to: candidateEmail,
            subject: emailContent.subject,
            text: emailContent.text,
            html: emailContent.html,
            senderName: effectiveCompanyName,
          });
          console.info(`[submitAttemptByToken] Confirmation email sent successfully to ${candidateEmail} for ${assessmentTitle} (${effectiveCompanyName})`);
        } catch (emailErr) {
          console.error(`[submitAttemptByToken] Failed to dispatch confirmation email to ${candidateEmail}:`, emailErr.message);
        }
      });
      delete submissionResult._notificationData;
    }

    return submissionResult;
  }

  async submitAttempt(payload) {
    return this.submitAttemptByToken(payload);
  }

  /**
   * ------------------------------------------------------------
   * Get Paginated Assessment Results for HR Dashboard
   * ------------------------------------------------------------
   */
  async getAssessmentResults({ assessmentId, query, user, companyId = null }) {
    const assessment = await assertAssessmentResultAccess({
      assessmentId,
      user,
      companyId,
    });

    const {
      page = 1,
      limit = 10,
      search,
      status,
      passed,
      sortBy = "createdAt",
      sortOrder = "desc",
    } = query || {};

    const pageNum = Number(page) || 1;
    const limitNum = Number(limit) || 10;
    const skip = (pageNum - 1) * limitNum;
    const take = limitNum;

    const where = {
      assessmentId,
    };

    if (status) {
      where.status = status;
    }

    if (typeof passed === "boolean") {
      where.passed = passed;
    }

    if (search) {
      where.candidate = {
        OR: [
          {
            firstName: {
              contains: search,
              mode: "insensitive",
            },
          },
          {
            lastName: {
              contains: search,
              mode: "insensitive",
            },
          },
          {
            email: {
              contains: search,
              mode: "insensitive",
            },
          },
        ],
      };
    }

    let orderBy;

    if (sortBy === "candidateName") {
      orderBy = [
        {
          candidate: {
            firstName: sortOrder,
          },
        },
        {
          candidate: {
            lastName: sortOrder,
          },
        },
      ];
    } else if (sortBy === "candidateEmail") {
      orderBy = {
        candidate: {
          email: sortOrder,
        },
      };
    } else {
      orderBy = {
        [sortBy]: sortOrder,
      };
    }

    const [attempts, total] = await Promise.all([
      attemptRepository.listAssessmentResults({
        where,
        skip,
        take: limitNum,
        orderBy,
      }),
      attemptRepository.countAssessmentResults(where),
    ]);

    return {
      assessment,

      data: attempts.map(attemptDto.toHrResultListItem),

      meta: {
        total,

        page,

        limit,

        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * ------------------------------------------------------------
   * Get Assessment Analytics for HR Dashboard
   * ------------------------------------------------------------
   */
  async getAssessmentAnalytics({ assessmentId, user, companyId = null }) {
    const assessment = await assertAssessmentResultAccess({
      assessmentId,
      user,
      companyId,
    });

    const baseWhere = {
      assessmentId,
    };

    const submittedWhere = {
      assessmentId,
      status: "SUBMITTED",
    };

    const [statusCounts, scoreAggregate, passFail, questionRows] =
      await Promise.all([
        attemptRepository.countAttemptsByStatus(baseWhere),

        attemptRepository.aggregateSubmittedScores(submittedWhere),

        attemptRepository.countPassedAttempts(submittedWhere),

        attemptRepository.getQuestionPerformance(assessmentId),
      ]);

    const analytics = attemptDto.toHrAnalyticsResponse({
      assessment,

      statusCounts,

      scoreAggregate,

      passFail,
    });

    return {
      ...analytics,

      questionPerformance:
        attemptDto.toQuestionPerformanceResponse(questionRows),
    };
  }

  /**
   * ------------------------------------------------------------
   * Get Detailed Candidate Attempt Result for HR
   * ------------------------------------------------------------
   */
  async getAttemptResultDetail({ assessmentId, attemptId, user, companyId = null }) {
    await assertAssessmentResultAccess({
      assessmentId,
      user,
      companyId,
    });

    const attempt = await attemptRepository.findAttemptResultDetail({
      assessmentId,
      attemptId,
    });

    if (!attempt) {
      throw createServiceError(
        ATTEMPT_RESULT_ERROR_CODES.ATTEMPT_NOT_FOUND,
        "Assessment attempt not found.",
        404
      );
    }

    return attemptDto.toHrAttemptResultResponse(attempt);
  }

  /**
   * ------------------------------------------------------------
   * Send Candidate Email OTP
   * ------------------------------------------------------------
   */
  async sendCandidateOtp({ email, invitationToken, now = new Date(), emailService, invitationRepository }, tx) {
    const normalizedEmail = email.trim().toLowerCase();

    // 1. Validate invitation token
    const invRepo = invitationRepository || attemptRepository;
    let invitation;
    try {
      if (typeof invRepo.findUsableByToken === "function") {
        invitation = await invRepo.findUsableByToken(invitationToken, tx);
      } else {
        invitation = await this.findInvitationByRawToken(invitationToken, tx);
      }
    } catch (err) {
      throw new BadRequestError(
        "Unable to process verification request.",
        "INVALID_INVITATION"
      );
    }

    if (!invitation) {
      throw new BadRequestError(
        "Unable to process verification request.",
        "INVALID_INVITATION"
      );
    }

    const invitationEmail = (invitation.email || invitation.candidate?.email || "").toLowerCase();

    if (!invitationEmail || invitationEmail !== normalizedEmail) {
      throw new BadRequestError(
        "Unable to process verification request.",
        "INVALID_INVITATION"
      );
    }

    // 2. 60-second cooldown check
    const cooldownStart = new Date(now.getTime() - OTP_CONFIG.RESEND_COOLDOWN_SECONDS * 1000);
    const recentOtp = await attemptRepository.findRecentCandidateOtp(
      {
        email: normalizedEmail,
        purpose: OTP_PURPOSE.ASSESSMENT_VERIFICATION,
        since: cooldownStart,
        now,
      },
      tx
    );

    if (recentOtp) {
      const elapsedSeconds = Math.floor((now.getTime() - recentOtp.createdAt.getTime()) / 1000);
      const remainingSeconds = Math.max(0, OTP_CONFIG.RESEND_COOLDOWN_SECONDS - elapsedSeconds);

      const error = new AppError(
        "Please wait before requesting another OTP.",
        { statusCode: 429, code: OTP_ERROR_CODES.OTP_COOLDOWN }
      );
      error.retryAfterSeconds = remainingSeconds;
      throw error;
    }

    // 3. Hourly rate limit check (5 requests/hour)
    const hourlyLimitStart = new Date(now.getTime() - 3600 * 1000);
    const hourlyCount = await attemptRepository.countCandidateOtpRequests(
      {
        email: normalizedEmail,
        purpose: OTP_PURPOSE.ASSESSMENT_VERIFICATION,
        since: hourlyLimitStart,
        now,
      },
      tx
    );

    if (hourlyCount >= OTP_CONFIG.MAX_REQUESTS_PER_HOUR) {
      throw new AppError(
        "Too many OTP requests. Please try again later.",
        { statusCode: 429, code: OTP_ERROR_CODES.OTP_RATE_LIMITED }
      );
    }

    // 4. Generate cryptographically secure OTP & hash
    const otp = generateNumericOtp();
    let otpHash;
    try {
      otpHash = await hashOtp(otp);
    } catch (err) {
      throw new AppError(
        "Unable to process verification request.",
        { statusCode: 500, code: "OTP_HASH_FAILED" }
      );
    }
    const expiresAt = createOtpExpiryDate(now);

    // 5. Save hashed OTP to database
    await attemptRepository.createCandidateOtp(
      {
        email: normalizedEmail,
        otpHash,
        purpose: OTP_PURPOSE.ASSESSMENT_VERIFICATION,
        maxAttempts: OTP_CONFIG.MAX_ATTEMPTS,
        expiresAt,
      },
      tx
    );

    // 6. Resolve hiring company name dynamically (Source of Truth: Assessment & creator company)
    const dbClient = tx || prisma;
    let otpCompanyName = null;

    // A. Direct assessment creator's companyMember from preloaded invitation.assessment
    const creatorCompany = invitation.assessment?.createdBy?.companyMembers?.[0]?.company?.name;
    if (creatorCompany && creatorCompany.trim()) {
      otpCompanyName = creatorCompany.trim();
    }

    // B. Direct DB lookup for assessment creator's companyMember
    if (!otpCompanyName && invitation.assessment?.createdById) {
      try {
        const creatorMembers = await dbClient.companyMember.findMany({
          where: { userId: invitation.assessment.createdById },
          select: { company: { select: { name: true } } },
          take: 2,
        });
        if (creatorMembers.length === 1 && creatorMembers[0]?.company?.name) {
          otpCompanyName = creatorMembers[0].company.name.trim();
        }
      } catch (_) {}
    }

    // C. Lookup assessment by assessmentId if assessment relation was not preloaded
    if (!otpCompanyName && invitation.assessmentId) {
      try {
        const assmt = await dbClient.assessment.findUnique({
          where: { id: invitation.assessmentId },
          select: {
            createdById: true,
            createdBy: {
              select: {
                companyMembers: {
                  select: {
                    company: { select: { name: true } },
                  },
                },
              },
            },
          },
        });
        const assmtCompName = assmt?.createdBy?.companyMembers?.[0]?.company?.name;
        if (assmtCompName && assmtCompName.trim()) {
          otpCompanyName = assmtCompName.trim();
        } else if (assmt?.createdById) {
          const creatorMembers = await dbClient.companyMember.findMany({
            where: { userId: assmt.createdById },
            select: { company: { select: { name: true } } },
            take: 2,
          });
          if (creatorMembers.length === 1 && creatorMembers[0]?.company?.name) {
            otpCompanyName = creatorMembers[0].company.name.trim();
          }
        }
      } catch (_) {}
    }

    // D. Assessment game configuration company fallback
    if (!otpCompanyName && invitation.assessment?.games) {
      try {
        const savedCompanyId = invitation.assessment.games.find(g => g.config?.companyId)?.config?.companyId;
        if (savedCompanyId) {
          const comp = await dbClient.company.findUnique({
            where: { id: savedCompanyId },
            select: { name: true },
          });
          if (comp?.name) otpCompanyName = comp.name.trim();
        }
      } catch (_) {}
    }

    // E. Only if assessment has no company at all, fallback to candidate profile's company
    if (!otpCompanyName && invitation.candidate?.company?.name) {
      otpCompanyName = invitation.candidate.company.name.trim();
    }
    if (!otpCompanyName && invitation.candidateId) {
      try {
        const candProfile = await dbClient.candidateProfile.findUnique({
          where: { id: invitation.candidateId },
          select: { companyId: true, company: { select: { name: true } } },
        });
        if (candProfile?.company?.name) {
          otpCompanyName = candProfile.company.name.trim();
        } else if (candProfile?.companyId) {
          const comp = await dbClient.company.findUnique({
            where: { id: candProfile.companyId },
            select: { name: true },
          });
          if (comp?.name) otpCompanyName = comp.name.trim();
        }
      } catch (_) {}
    }

    const effectiveOtpCompanyName = otpCompanyName || "HireQuest";

    // Resolve candidate name dynamically (handles single name or first name + last name/caste with clean space)
    let candidateName = null;
    const directFirst = (invitation.candidate?.firstName || "").trim();
    const directLast = (invitation.candidate?.lastName || "").trim();
    if (directFirst || directLast) {
      candidateName = [directFirst, directLast].filter(Boolean).join(" ");
    } else if (invitation.candidate?.name && typeof invitation.candidate.name === "string") {
      candidateName = invitation.candidate.name.trim();
    }

    if (!candidateName && invitation.candidateId) {
      try {
        const candidateProfile = await dbClient.candidateProfile.findUnique({
          where: { id: invitation.candidateId },
          select: { firstName: true, lastName: true },
        });
        if (candidateProfile) {
          const f = (candidateProfile.firstName || "").trim();
          const l = (candidateProfile.lastName || "").trim();
          if (f || l) {
            candidateName = [f, l].filter(Boolean).join(" ");
          }
        }
      } catch (_) {}
    }

    const effectiveCandidateName = candidateName && candidateName.trim() ? candidateName.trim() : "Candidate";

    // 7. Resolve Company Branding for OTP Email
    let otpCompany = null;
    const resolvedCompanyId = invitation.companyId || invitation.assessment?.companyId;
    if (resolvedCompanyId) {
      try {
        otpCompany = await dbClient.company.findUnique({
          where: { id: resolvedCompanyId },
          select: {
            id: true,
            name: true,
            slug: true,
            logoUrl: true,
            brandColor: true,
            brandTagline: true,
            showPoweredByHireQuest: true,
          },
        });
      } catch (_) {}
    }

    // Queue OTP email asynchronously via Outbox (or mock emailService if provided for testing)
    try {
      if (emailService && typeof emailService.sendCandidateOtp === "function") {
        await emailService.sendCandidateOtp({
          email: normalizedEmail,
          otp,
          expiresAt,
          companyName: otpCompany?.name || effectiveOtpCompanyName,
          candidateName: effectiveCandidateName,
          company: otpCompany,
        });
      } else {
        await createOutboxEvent(
          {
            eventType: COMPANY_OUTBOX_CONSTANTS.EVENT_TYPES.CANDIDATE_OTP_EMAIL,
            aggregateId: normalizedEmail,
            payload: {
              email: normalizedEmail,
              otp,
              expiresAt: expiresAt.toISOString(),
              companyName: otpCompany?.name || effectiveOtpCompanyName,
              candidateName: effectiveCandidateName,
              company: otpCompany,
            },
          },
          tx
        );
      }
    } catch (err) {
      const error = new AppError(
        "OTP email queueing failed.",
        { statusCode: 500, code: "OTP_EMAIL_QUEUEING_FAILED" }
      );
      error.cause = err;
      throw error;
    }

    return {
      cooldownSeconds: OTP_CONFIG.RESEND_COOLDOWN_SECONDS,
      expiresAt,
    };
  }

  /**
   * ------------------------------------------------------------
   * Verify Candidate Email OTP
   * ------------------------------------------------------------
   */
  async verifyCandidateOtp({ email, otp, invitationToken, now = new Date(), invitationRepository }, tx) {
    const normalizedEmail = email.trim().toLowerCase();

    // 1. Validate invitation token
    const invRepo = invitationRepository || attemptRepository;
    let invitation;
    try {
      if (typeof invRepo.findUsableByToken === "function") {
        invitation = await invRepo.findUsableByToken(invitationToken, tx);
      } else {
        invitation = await this.findInvitationByRawToken(invitationToken, tx, { lean: true });
      }
    } catch (err) {
      throw new BadRequestError(
        "Invalid verification request.",
        "INVALID_INVITATION"
      );
    }

    if (!invitation) {
      throw new BadRequestError(
        "Invalid verification request.",
        "INVALID_INVITATION"
      );
    }

    const invitationEmail = (invitation.email || invitation.candidate?.email || "").toLowerCase();

    if (!invitationEmail || invitationEmail !== normalizedEmail) {
      throw new BadRequestError(
        "Invalid verification request.",
        "INVALID_INVITATION"
      );
    }

    // 2. Find active OTP
    const otpRecord = await attemptRepository.findLatestCandidateOtp(
      {
        email: normalizedEmail,
        purpose: OTP_PURPOSE.ASSESSMENT_VERIFICATION,
        now,
      },
      tx
    );

    if (!otpRecord) {
      throw new BadRequestError(
        "Invalid or expired OTP.",
        OTP_ERROR_CODES.OTP_NOT_FOUND
      );
    }

    // 3. Expiry check
    if (isOtpExpired(otpRecord.expiresAt, now)) {
      await attemptRepository.invalidateCandidateOtp({ id: otpRecord.id, now }, tx);
      throw new BadRequestError(
        "OTP has expired. Please request a new code.",
        OTP_ERROR_CODES.OTP_EXPIRED
      );
    }

    // 4. Maximum attempt protection check
    if (hasExceededOtpAttempts(otpRecord.attemptsCount, otpRecord.maxAttempts)) {
      await attemptRepository.invalidateCandidateOtp({ id: otpRecord.id, now }, tx);
      throw new AppError(
        "Maximum invalid attempts exceeded.",
        { statusCode: 429, code: OTP_ERROR_CODES.OTP_MAX_ATTEMPTS }
      );
    }

    // 5. Constant-time hash comparison
    let isValid = false;
    try {
      isValid = await verifyOtpHash(otp, otpRecord.otpHash);
    } catch (_err) {
      isValid = false;
    }

    // 6. Wrong OTP handling
    if (!isValid) {
      const updated = await attemptRepository.incrementOtpAttempts({ id: otpRecord.id, now }, tx);

      if (typeof updated === "object" && updated.count === 0) {
        throw new BadRequestError(
          "Invalid or expired OTP.",
          OTP_ERROR_CODES.OTP_NOT_FOUND
        );
      }

      const attemptsUsed = otpRecord.attemptsCount + 1;
      const attemptsRemaining = Math.max(0, otpRecord.maxAttempts - attemptsUsed);

      if (attemptsRemaining === 0) {
        await attemptRepository.invalidateCandidateOtp({ id: otpRecord.id, now }, tx);
      }

      if (attemptsRemaining > 0) {
        throw new BadRequestError(
          `Invalid OTP code. ${attemptsRemaining} attempts remaining.`,
          OTP_ERROR_CODES.INVALID_OTP
        );
      } else {
        throw new AppError(
          "Maximum invalid attempts exceeded.",
          { statusCode: 429, code: OTP_ERROR_CODES.OTP_MAX_ATTEMPTS }
        );
      }
    }

    // 7. Atomically consume OTP
    const verified = await attemptRepository.markCandidateOtpVerified(
      {
        id: otpRecord.id,
        verifiedAt: now,
        now,
      },
      tx
    );

    if (typeof verified === "object" && verified.count !== 1) {
      throw new ConflictError(
        "OTP has already been used or expired.",
        OTP_ERROR_CODES.OTP_ALREADY_VERIFIED
      );
    }

    // 8. Create short-lived verification access session
    const candidateAccessToken = generateVerificationSessionToken();
    const sessionTokenHash = hashVerificationSessionToken(candidateAccessToken);
    const sessionExpiresAt = createVerificationSessionExpiryDate(now);

    await attemptRepository.createVerificationSession(
      {
        candidateId: invitation.candidateId,
        assessmentId: invitation.assessmentId,
        candidateAssessmentId: invitation.candidateAssessmentId || invitation.id,
        tokenHash: sessionTokenHash,
        expiresAt: sessionExpiresAt,
      },
      tx
    );

    return {
      verified: true,
      candidateAccessToken,
      candidateAssessmentId: invitation.candidateAssessmentId || invitation.id,
      assessmentId: invitation.assessmentId,
      candidateId: invitation.candidateId,
      expiresAt: sessionExpiresAt,
      verifiedAt: now,
    };
  }

  /**
   * Get Current Active Candidate Assessment Attempt
   */
  async getCurrentCandidateAttempt({ candidateAssessmentId, candidateSession, token, now = new Date() }) {
    const effectiveCandidateAssessmentId = candidateAssessmentId || candidateSession?.candidateAssessmentId;
    const effectiveCandidateId = candidateSession?.candidateId;
    const effectiveAssessmentId = candidateSession?.assessmentId;

    const hasSessionOrAssessment = Boolean(
      effectiveCandidateAssessmentId || (effectiveCandidateId && effectiveAssessmentId)
    );

    if (!hasSessionOrAssessment && !token) {
      throw unauthorized("Candidate verification session or token is required.", "INVALID_CANDIDATE_SESSION");
    }

    let attempt = null;

    if (hasSessionOrAssessment) {
      attempt = await attemptRepository.findCurrentAttempt({
        candidateAssessmentId: effectiveCandidateAssessmentId,
        candidateId: effectiveCandidateId,
        assessmentId: effectiveAssessmentId,
      });
    }

    if (!attempt && token) {
      const tokenHash = attemptMapper.hashInvitationToken(token.trim());
      const invitation = await attemptRepository.findInvitationByTokenHash(tokenHash);
      if (invitation) {
        attempt = await attemptRepository.findActiveAttempt({
          assessmentId: invitation.assessmentId,
          candidateId: invitation.candidateId,
        });
      }
    }

    if (!attempt) {
      return null;
    }

    if (attempt.expiresAt && attempt.expiresAt <= now && attempt.status === "IN_PROGRESS") {
      await this.expireAttempt({
        attemptId: attempt.id,
        now,
      });

      const sanitizedAttempt = attemptDto.toCandidateCurrentAttemptResponse({ ...attempt, status: "EXPIRED" }, now);
      return {
        success: true,
        data: sanitizedAttempt,
        expired: true,
        attemptId: attempt.id,
        status: "EXPIRED",
        attempt: sanitizedAttempt,
      };
    }

    if (attempt && attempt.status === "IN_PROGRESS") {
      await attemptAuditService.recordAttemptAudit({
        event: "ATTEMPT_RESUMED",
        attemptId: attempt.id,
        candidateId: attempt.candidateId,
        assessmentId: attempt.assessmentId,
        metadata: {
          attemptNumber: attempt.attemptNumber,
        },
      }).catch(() => { });
    }

    if (attempt?.assessment) {
      await this.enrichAssessmentWithCompanyGameConfig(attempt.assessment);
    }

    const sanitizedAttempt = attemptDto.toCandidateCurrentAttemptResponse(attempt, now);
    return {
      success: true,
      data: sanitizedAttempt,
      expired: false,
      status: attempt.status,
      attempt: sanitizedAttempt,
    };
  }

  /**
   * Real-Time Candidate Answer Autosave Workflow
   */
  async saveCandidateAnswer({
    candidateAssessmentId,
    candidateSession,
    token,
    attemptQuestionId,
    questionId,
    selectedOptionIds,
    answerText,
    version: expectedVersion,
    now = new Date(),
  }) {
    const rawToken = token || candidateSession?.invitationToken || candidateSession?.token;
    const isMockId = candidateAssessmentId && String(candidateAssessmentId).startsWith("att_");
    const targetCandidateAssessmentId = !isMockId
      ? (candidateAssessmentId || candidateSession?.candidateAssessmentId)
      : null;

    const effectiveCandidateId = candidateSession?.candidateId;
    const effectiveAssessmentId = candidateSession?.assessmentId;

    let attempt = null;

    // 1. Primary Targeted Lookup by DB ID (Single Query Resolution)
    if (targetCandidateAssessmentId && !String(targetCandidateAssessmentId).startsWith("att_")) {
      try {
        attempt = await attemptRepository.findAttemptById(targetCandidateAssessmentId);
      } catch (_e) { }

      // Authorization guard: Ensure attempt belongs to the active verified candidate
      if (attempt && effectiveCandidateId && attempt.candidateId && String(attempt.candidateId) !== String(effectiveCandidateId)) {
        attempt = null; // Discard unauthorized match
      }
    }

    // 2. Fallback Lookups ONLY if explicit attemptId was missing or unresolved
    if (!attempt && rawToken) {
      try {
        const inv = await this.findInvitationByRawToken(rawToken);
        if (inv) {
          attempt = await attemptRepository.findCurrentAttempt({
            candidateId: inv.candidateId,
            assessmentId: inv.assessmentId,
          });
          if (!attempt) {
            attempt = await attemptRepository.findActiveAttemptByCandidateAndAssessment(
              inv.candidateId,
              inv.assessmentId
            );
          }
        }
      } catch (_e) { }
    }

    if (!attempt && candidateSession && effectiveCandidateId) {
      try {
        attempt = await attemptRepository.findCurrentAttempt({
          candidateId: effectiveCandidateId,
          assessmentId: effectiveAssessmentId,
        });
      } catch (_e) { }
    }

    if (!attempt) {
      try {
        const attemptModel = prisma.candidateAttempt || prisma.assessmentAttempt;
        if (attemptModel) {
          attempt = await attemptModel.findFirst({
            where: {
              status: { in: ["IN_PROGRESS", "NOT_STARTED"] },
            },
            orderBy: { startedAt: "desc" },
          });
        }
      } catch (_e) { }
    }

    if (!attempt) {
      throw new NotFoundError(
        "No active assessment attempt found.",
        "ACTIVE_ATTEMPT_NOT_FOUND"
      );
    }

    if (attempt.status === "NOT_STARTED") {
      try {
        await attemptRepository.updateAttemptStatus(attempt.id, "IN_PROGRESS");
        attempt.status = "IN_PROGRESS";
      } catch (_e) { }
    }

    if (attempt.status !== "IN_PROGRESS") {
      throw new ConflictError(
        "Answers can only be saved while the attempt is in progress.",
        "ATTEMPT_NOT_ACTIVE"
      );
    }

    if (attempt.expiresAt && new Date(attempt.expiresAt) <= now) {
      await attemptRepository.expireAttemptIfActive({ id: attempt.id, now });
      throw new ConflictError(
        "Assessment attempt has expired.",
        "ATTEMPT_EXPIRED"
      );
    }

    // Intercept GAME_RESULT payloads to prevent them from hitting the DB as AttemptQuestions
    if (typeof answerText === "string" && answerText.includes('"GAME_RESULT"')) {
      try {
        const parsed = JSON.parse(answerText);
        if (parsed.type === "GAME_RESULT") {
          return {
            attemptId: attempt.id,
            questionId: questionId || parsed.sectionId,
            attemptQuestionId: attemptQuestionId || parsed.sectionId,
            version: 1,
            savedAt: now,
            status: attempt.status,
          };
        }
      } catch (e) { }
    }

    let attemptQuestion = await attemptRepository.findAttemptQuestion({
      id: attemptQuestionId,
      questionId,
      attemptId: attempt.id,
    });

    if (!attemptQuestion && (questionId || attemptQuestionId)) {
      try {
        const client = prisma;
        attemptQuestion = await client.attemptQuestion.create({
          data: {
            attemptId: attempt.id,
            questionId: questionId || attemptQuestionId,
            sequence: 1,
            questionSnapshot: {},
          },
          include: {
            question: {
              include: {
                options: { select: { id: true } },
              },
            },
          },
        });
      } catch (_e) { }
    }

    if (!attemptQuestion) {
      attemptMetrics.recordSecurityEvent("QUESTION_TAMPERING");
      void attemptAuditService.recordSecurityEvent({
        event: "QUESTION_TAMPERING",
        attemptId: attempt.id,
        candidateId: attempt.candidateId,
        assessmentId: attempt.assessmentId,
        questionId,
        metadata: {
          reason: "QUESTION_NOT_IN_ATTEMPT",
        },
      }).catch(() => { });
      throw new NotFoundError(
        "Attempt question was not found for this candidate attempt.",
        "ATTEMPT_QUESTION_NOT_FOUND"
      );
    }

    const question = attemptQuestion.question || attemptQuestion.questionSnapshot || {};
    const qType = question?.type || attemptQuestion?.type || "SINGLE_CHOICE";
    const hasOptions = Array.isArray(selectedOptionIds);
    const hasText = typeof answerText === "string" && answerText.length > 0;
    const isObjective = ["SINGLE_CHOICE", "MULTIPLE_CHOICE", "TRUE_FALSE"].includes(qType);

    if (isObjective && !hasOptions) {
      throw new BadRequestError("This objective question requires option selection.", "OPTIONS_REQUIRED");
    }

    if (!isObjective && !hasText) {
      throw new BadRequestError("This subjective question requires a text answer.", "TEXT_ANSWER_REQUIRED");
    }

    if (hasOptions && question.options && question.options.length > 0) {
      const validOptionIds = new Set(question.options.map((opt) => opt.id));
      const uniqueIds = new Set(selectedOptionIds);

      if (uniqueIds.size !== selectedOptionIds.length) {
        throw new BadRequestError("Duplicate option selections are not allowed.", "DUPLICATE_OPTIONS");
      }

      const invalidOption = selectedOptionIds.find((id) => !validOptionIds.has(id));
      if (invalidOption) {
        throw new BadRequestError("One or more selected options are invalid for this question.", "INVALID_OPTIONS");
      }

      if ((qType === "SINGLE_CHOICE" || qType === "TRUE_FALSE") && selectedOptionIds.length !== 1) {
        throw new BadRequestError("Single choice questions require exactly one selected option.", "INVALID_OPTION_COUNT");
      }
    }

    const targetQuestionId = attemptQuestion.questionId;
    const payloadOptionIds = hasOptions ? selectedOptionIds.map((item) => String(item?.id || item)) : [];
    const payloadText = hasText ? String(answerText) : null;

    // Stale Request Protection: If client provided an expectedVersion and a newer version already exists, skip overwrite.
    if (typeof expectedVersion === "number" && expectedVersion > 0) {
      const existingAnswer = await attemptRepository.findAttemptAnswer({
        attemptId: attempt.id,
        questionId: targetQuestionId,
      });

      if (existingAnswer && existingAnswer.version > expectedVersion) {
        return {
          attemptId: attempt.id,
          questionId: targetQuestionId,
          attemptQuestionId: attemptQuestion.id,
          version: existingAnswer.version,
          savedAt: existingAnswer.updatedAt || now,
          status: attempt.status,
        };
      }
    }

    // Atomic PostgreSQL Upsert to avoid row-locking transaction queue backlogs
    const answer = await attemptRepository.upsertAttemptAnswer({
      attemptId: attempt.id,
      questionId: targetQuestionId,
      selectedOptionIds: payloadOptionIds,
      answerText: payloadText,
    });

    attemptMetrics.recordAnswerUpdated();

    // Asynchronous audit logging (non-blocking)
    void attemptAuditService.recordAttemptAudit({
      event: "ANSWER_UPDATED",
      attemptId: attempt.id,
      candidateId: attempt.candidateId,
      assessmentId: attempt.assessmentId,
      questionId: targetQuestionId,
      metadata: {
        version: answer.version,
      },
    }).catch(() => { });

    attemptFailureService.beforeAnswerCommit();

    return {
      attemptId: attempt.id,
      questionId: targetQuestionId,
      attemptQuestionId: attemptQuestion.id,
      version: answer.version || 1,
      savedAt: answer?.updatedAt || now,
      status: attempt.status,
    };
  }

  /**
   * Submit Candidate Assessment Attempt Workflow (Verification Session Integrated)
   */
  async submitCandidateAttempt({ candidateAssessmentId, candidateSession, token, responses, gameResults, score: clientScore, now = new Date() }) {
    const rawToken = token || candidateSession?.invitationToken || candidateSession?.token;
    const isMockId = candidateAssessmentId && String(candidateAssessmentId).startsWith("att_");
    let effectiveCandidateAssessmentId = !isMockId ? (candidateAssessmentId || candidateSession?.candidateAssessmentId || candidateSession?.candidateAttemptId) : null;

    if (!effectiveCandidateAssessmentId && rawToken) {
      try {
        const invitation = await this.findInvitationByRawToken(rawToken);
        if (invitation) {
          const found = await attemptRepository.findActiveAttemptByCandidateAndAssessment(
            invitation.candidateId,
            invitation.assessmentId
          );
          if (found) effectiveCandidateAssessmentId = found.id;
        }
      } catch (_e) { }
    }

    if (!effectiveCandidateAssessmentId && !rawToken && !candidateSession) {
      throw new UnauthorizedError(
        "Candidate verification session or token is required.",
        "INVALID_CANDIDATE_SESSION"
      );
    }

    const submissionResult = await runTransaction(async (tx) => {
      let currentAttempt = null;

      // 1. Try finding by ID if effective candidate assessment ID is a real DB ID (not att_...)
      if (effectiveCandidateAssessmentId && !String(effectiveCandidateAssessmentId).startsWith("att_")) {
        try {
          currentAttempt = await attemptRepository.findAttemptById(effectiveCandidateAssessmentId, tx);
        } catch (_e) { }

        if (!currentAttempt) {
          try {
            currentAttempt = await attemptRepository.findCurrentAttempt({
              candidateAssessmentId: effectiveCandidateAssessmentId,
            }, tx);
          } catch (_e) { }
        }
      }

      // 2. Try finding by raw token / invitation
      if (!currentAttempt && rawToken) {
        try {
          const inv = await this.findInvitationByRawToken(rawToken, tx);
          if (inv) {
            currentAttempt = await attemptRepository.findCurrentAttempt({
              candidateId: inv.candidateId,
              assessmentId: inv.assessmentId,
            }, tx);
            if (!currentAttempt) {
              currentAttempt = await attemptRepository.findActiveAttemptByCandidateAndAssessment(
                inv.candidateId,
                inv.assessmentId,
                tx
              );
            }
          }
        } catch (_e) { }
      }

      // 3. Try finding by candidateSession
      if (!currentAttempt && candidateSession) {
        const candidateId = candidateSession.candidateId || candidateSession.id;
        const assessmentId = candidateSession.assessmentId;
        if (candidateId) {
          try {
            currentAttempt = await attemptRepository.findCurrentAttempt({
              candidateId,
              assessmentId,
            }, tx);
          } catch (_e) { }
        }
      }

      // 4. Auto-heal/start attempt in DB if missing but token is available
      if (!currentAttempt && rawToken) {
        try {
          const startedRes = await this.startAttemptByToken({ token: rawToken, candidateSession });
          currentAttempt = startedRes?.attempt || (startedRes?.id ? startedRes : null);
        } catch (_e) { }
      }

      if (!currentAttempt) {
        throw new NotFoundError(
          "No active assessment attempt found.",
          ATTEMPT_SUBMIT_ERROR_CODES.ATTEMPT_NOT_FOUND
        );
      }

      const lockedAttempt = await attemptRepository.lockAttemptRow(currentAttempt.id, tx);
      if (!lockedAttempt) {
        throw new NotFoundError(
          "Assessment attempt could not be locked.",
          ATTEMPT_SUBMIT_ERROR_CODES.ATTEMPT_NOT_FOUND
        );
      }

      // Enforce candidate ownership on locked attempt
      if (
        candidateSession?.candidateId &&
        lockedAttempt.candidateId &&
        lockedAttempt.candidateId !== candidateSession.candidateId
      ) {
        throw new ForbiddenError(
          "You are not authorized to submit this assessment attempt.",
          "ATTEMPT_OWNERSHIP_DENIED"
        );
      }

      // Enforce hiring company's subscription status before accepting submission
      if (lockedAttempt.assessmentId) {
        const assessment = await tx.assessment.findUnique({
          where: { id: lockedAttempt.assessmentId },
          select: { companyId: true },
        });
        if (assessment?.companyId) {
          const { checkCompanyPlanStatus } = require("../plan");
          const company = await tx.company.findUnique({
            where: { id: assessment.companyId },
            select: {
              id: true,
              plan: true,
              planStatus: true,
              planExpiresAt: true,
              status: true,
            },
          });

          if (company) {
            if (company.status === "SUSPENDED") {
              throw new ConflictError(
                "The hiring organization's workspace is currently suspended. Please contact the hiring team.",
                "COMPANY_SUSPENDED"
              );
            }
            const planCheck = await checkCompanyPlanStatus(company, tx);
            if (planCheck.isExpired) {
              throw new ConflictError(
                "The hiring organization's subscription has expired. Submission is temporarily unavailable. Please contact the hiring team.",
                "PLAN_EXPIRED"
              );
            }
          }
        }
      }

      attemptFailureService.beforeSubmit();

      if (lockedAttempt.status === "SUBMITTED") {
        attemptMetrics.recordAlreadySubmitted();
        await attemptAuditService.recordSecurityEvent({
          event: "ATTEMPT_ALREADY_SUBMITTED",
          attemptId: lockedAttempt.id,
          candidateId: lockedAttempt.candidateId,
          assessmentId: lockedAttempt.assessmentId,
          metadata: {
            reason: "REPEATED_SUBMIT",
          },
        });
        return {
          alreadySubmitted: true,
          attemptId: lockedAttempt.id,
          status: "SUBMITTED",
          submittedAt: lockedAttempt.submittedAt,
          score: Number(lockedAttempt.score || 0),
          percentage: Number(lockedAttempt.percentage || 0),
          passed: Boolean(lockedAttempt.passed || lockedAttempt.result === "PASS"),
        };
      }

      if (lockedAttempt.status !== "IN_PROGRESS") {
        throw new ConflictError(
          "Assessment attempt cannot be submitted in its current state.",
          ATTEMPT_SUBMIT_ERROR_CODES.ATTEMPT_NOT_SUBMITTABLE
        );
      }

      if (lockedAttempt.expiresAt && new Date(lockedAttempt.expiresAt) <= now) {
        await attemptRepository.expireAttemptIfActive(lockedAttempt.id, now, tx);
        throw new ConflictError(
          "Assessment attempt has expired.",
          ATTEMPT_SUBMIT_ERROR_CODES.ATTEMPT_EXPIRED
        );
      }

      // 0. Persist any answers provided in the submission payload before evaluation
      if (responses && typeof responses === "object" && Object.keys(responses).length > 0) {
        try {
          const db = tx || prisma;
          const attemptQuestionModel = db.attemptQuestion;
          const validQuestions = await attemptQuestionModel.findMany({
            where: { attemptId: lockedAttempt.id },
            select: { questionId: true },
          });
          const validQuestionIds = new Set(validQuestions.map((q) => q.questionId));

          // Flatten nested section responses if present: { [sectionId]: { [qId]: optionId } }
          const flatAnswers = [];
          for (const [key, val] of Object.entries(responses)) {
            if (!val) continue;
            if (
              typeof val === "object" &&
              !Array.isArray(val) &&
              !val.selectedOptionIds &&
              !val.optionId &&
              !val.answerText
            ) {
              for (const [subKey, subVal] of Object.entries(val)) {
                if (subVal !== undefined && subVal !== null) {
                  flatAnswers.push({ qId: subKey, val: subVal });
                }
              }
            } else {
              flatAnswers.push({ qId: key, val });
            }
          }

          for (const item of flatAnswers) {
            const matchedQuestionId = validQuestionIds.has(item.qId) ? item.qId : null;
            if (!matchedQuestionId) continue;

            let selectedOptionIds = [];
            let answerText = null;

            if (Array.isArray(item.val)) {
              selectedOptionIds = item.val.filter(Boolean).map((x) => String(x?.id || x));
            } else if (typeof item.val === "string" || typeof item.val === "number") {
              selectedOptionIds = [String(item.val)];
            } else if (typeof item.val === "object" && item.val !== null) {
              if (Array.isArray(item.val.selectedOptionIds)) {
                selectedOptionIds = item.val.selectedOptionIds.filter(Boolean).map((x) => String(x?.id || x));
              } else if (item.val.optionId) {
                selectedOptionIds = [String(item.val.optionId)];
              }
              if (typeof item.val.answerText === "string") {
                answerText = item.val.answerText;
              }
            }

            if (selectedOptionIds.length > 0 || (typeof answerText === "string" && answerText.length > 0)) {
              await attemptRepository.upsertAttemptAnswer(
                {
                  attemptId: lockedAttempt.id,
                  questionId: matchedQuestionId,
                  selectedOptionIds,
                  answerText,
                },
                tx
              );
            }
          }
        } catch (_upsertErr) {
          console.warn("[submitCandidateAttempt] Auto-upsert responses notice:", _upsertErr?.message);
        }
      }

      const attempt = await attemptRepository.findAttemptForEvaluation(lockedAttempt.id, tx);
      if (!attempt) {
        throw new NotFoundError(
          "Assessment attempt could not be loaded for evaluation.",
          ATTEMPT_SUBMIT_ERROR_CODES.ATTEMPT_NOT_FOUND
        );
      }

      let correctCount = 0;
      let incorrectCount = 0;
      let unansweredCount = 0;

      attemptFailureService.beforeSubmitEvaluation();

      const questionsList = Array.isArray(attempt.attemptQuestions)
        ? attempt.attemptQuestions
        : (Array.isArray(attempt.questions) ? attempt.questions : []);

      const evaluations = questionsList.map((attemptQuestion) => {
        const evalResult = this.evaluateAttemptQuestion({ attemptQuestion });
        if (evalResult.status === ATTEMPT_EVALUATION_STATUS.CORRECT) {
          correctCount += 1;
        } else if (evalResult.status === ATTEMPT_EVALUATION_STATUS.INCORRECT) {
          incorrectCount += 1;
        } else {
          unansweredCount += 1;
        }
        return {
          attemptQuestion,
          ...evalResult,
        };
      });

      const score = this.calculateAttemptScore(evaluations);
      const maximumScore = Number(attempt.assessment?.maximumScore || 100);

      // 1. Calculate Quiz Percentage
      const quizPercentage = questionsList.length > 0
        ? (correctCount / questionsList.length) * 100
        : null;

      // 2. Calculate Games Composite Score (prefer server-stored gameResults over client payload)
      let gameScoreAvg = null;
      const serverGameResults =
        lockedAttempt.gameResults && typeof lockedAttempt.gameResults === "object"
          ? lockedAttempt.gameResults
          : {};
      const hasServerGames = Object.keys(serverGameResults).length > 0;
      const effectiveGameResults = hasServerGames ? serverGameResults : (gameResults || {});
      const gameEntries = Object.values(effectiveGameResults).filter(
        (g) => g && typeof g.score === "number" && Number.isFinite(g.score)
      );

      if (gameEntries.length > 0) {
        const totalGamePoints = gameEntries.reduce(
          (sum, g) => sum + Math.min(100, Math.max(0, Number(g.score || 0))),
          0
        );
        gameScoreAvg = totalGamePoints / gameEntries.length;
      }

      // 3. Compute Weighted Hybrid Final Percentage (never trust raw clientScore override)
      let finalPercentage = 0;
      const quizWeight = Number(attempt.assessment?.quizWeight || 40);
      const gameWeight = Number(attempt.assessment?.gameWeight || 60);

      if (quizPercentage !== null && gameScoreAvg !== null) {
        finalPercentage = (quizPercentage * (quizWeight / 100)) + (gameScoreAvg * (gameWeight / 100));
      } else if (quizPercentage !== null) {
        finalPercentage = quizPercentage;
      } else if (gameScoreAvg !== null) {
        finalPercentage = gameScoreAvg;
      } else {
        finalPercentage = maximumScore > 0 ? (score.finalScore / maximumScore) * 100 : 0;
      }

      const normalizedPercentage = Number(Math.min(100, Math.max(0, finalPercentage)).toFixed(2));
      const passingScore = Number(attempt.assessment?.passingScore || 60);
      const isPassed = normalizedPercentage >= passingScore;

      // Parallelize answer evaluation persistence inside the transaction
      await Promise.all(
        evaluations.map((evaluation) => {
          const answerId = evaluation.attemptQuestion?.answers?.[0]?.id;
          if (!answerId) return Promise.resolve(null);
          return attemptRepository.persistAnswerEvaluation(
            {
              answerId,
              evaluationStatus: evaluation.status,
              marksAwarded: evaluation.positiveMarks - evaluation.negativeMarks,
              isCorrect: evaluation.isCorrect,
            },
            tx
          );
        })
      );

      attemptFailureService.afterSubmitEvaluation();
      attemptFailureService.beforeSubmitCommit();

      const submitted = await attemptRepository.submitAttempt(
        {
          attemptId: attempt.id,
          score: normalizedPercentage,
          percentage: normalizedPercentage,
          passed: isPassed,
          result: isPassed ? "PASS" : "FAIL",
          submittedAt: now,
        },
        tx
      );

      if (!submitted || (submitted.count !== undefined && submitted.count === 0)) {
        throw new ConflictError(
          "Assessment attempt was submitted by another request.",
          ATTEMPT_SUBMIT_ERROR_CODES.ATTEMPT_ALREADY_SUBMITTED
        );
      }

      attemptMetrics.recordAttemptSubmitted();

      await attemptAuditService.recordAttemptAudit({
        event: "ATTEMPT_SUBMITTED",
        attemptId: attempt.id,
        candidateId: attempt.candidateId,
        assessmentId: attempt.assessmentId,
        metadata: {
          attemptNumber: attempt.attemptNumber,
          score: normalizedPercentage,
          passed: isPassed,
          gameResults: effectiveGameResults,
        },
        tx,
      });

      if (attempt.candidateId && attempt.assessmentId) {
        try {
          const db = tx || prisma;
          await db.invitation.updateMany({
            where: {
              candidateId: attempt.candidateId,
              assessmentId: attempt.assessmentId,
            },
            data: {
              status: "COMPLETED",
            },
          });
        } catch (_invErr) { }
      }

      if (candidateSession?.id) {
        await attemptRepository.revokeVerificationSession({ id: candidateSession.id, revokedAt: now }, tx);
      }

      attemptFailureService.afterSubmit();

      const companyId =
        attempt.assessment?.companyId ||
        attempt.assessment?.createdBy?.companyMembers?.[0]?.companyId ||
        null;

      return {
        alreadySubmitted: false,
        attemptId: attempt.id,
        assessmentId: attempt.assessmentId,
        companyId,
        status: "SUBMITTED",
        submittedAt: now,
        score: normalizedPercentage,
        maximumScore,
        percentage: normalizedPercentage,
        passed: isPassed,
        correctCount,
        incorrectCount,
        unansweredCount,
      };
    });

    // Safely persist candidate game results outside the critical transaction
    const effectiveGameResultsForBg = gameResults || {};
    if (submissionResult?.attemptId && effectiveGameResultsForBg && typeof effectiveGameResultsForBg === "object") {
      global.setImmediate(async () => {
        try {
          if (prisma.gameResult) {
            const dbGames = await prisma.game.findMany({ select: { id: true, code: true, name: true } });
            const entries = Array.isArray(effectiveGameResultsForBg)
              ? effectiveGameResultsForBg.map((g, i) => [g.gameId || `game-${i}`, g])
              : Object.entries(effectiveGameResultsForBg);

            const clean = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

            for (const [key, gData] of entries) {
              if (!gData || typeof gData !== "object") continue;
              const searchKey = String(key || "").toLowerCase();
              const cleanSearch = clean(searchKey);
              const cleanGameId = clean(gData.gameId);
              const cleanSlug = clean(gData.slug);
              const cleanTitle = clean(gData.title || gData.name);

              const matchedGame = dbGames.find((bg) => {
                const bgId = bg.id;
                const bgCode = (bg.code || "").toLowerCase();
                const bgName = (bg.name || "").toLowerCase();
                const cleanCode = clean(bgCode);
                const cleanName = clean(bgName);

                // 1. Direct ID match
                if (bgId === key || bgId === gData.gameId) return true;

                // 2. Clean match without underscores or hyphens (e.g. "nqueens" === "nqueens")
                if (cleanCode && (cleanCode === cleanSearch || cleanCode === cleanGameId || cleanCode === cleanSlug)) return true;
                if (cleanName && (cleanName === cleanSearch || cleanName === cleanGameId || cleanName === cleanTitle)) return true;

                // 3. Keyword-based matching
                if (searchKey.includes("queen") || cleanSlug.includes("queen") || cleanTitle.includes("queen") || cleanGameId.includes("queen")) {
                  if (bgCode.includes("queen") || bgName.includes("queen") || cleanCode.includes("queen")) return true;
                }
                if (searchKey.includes("zip") || searchKey.includes("path") || cleanSlug.includes("zip") || cleanTitle.includes("zip")) {
                  if (bgCode.includes("zip") || bgCode.includes("path") || bgName.includes("zip") || bgName.includes("path")) return true;
                }
                if (searchKey.includes("tango") || cleanSlug.includes("tango") || cleanTitle.includes("tango")) {
                  if (bgCode.includes("tango") || bgName.includes("tango")) return true;
                }
                if (searchKey.includes("sudoku") || cleanSlug.includes("sudoku") || cleanTitle.includes("sudoku")) {
                  if (bgCode.includes("sudoku") || bgName.includes("sudoku")) return true;
                }
                if (searchKey.includes("mahjong") || cleanSlug.includes("mahjong") || cleanTitle.includes("mahjong")) {
                  if (bgCode.includes("mahjong") || bgName.includes("mahjong")) return true;
                }
                if (searchKey.includes("pipe") || cleanSlug.includes("pipe") || cleanTitle.includes("pipe")) {
                  if (bgCode.includes("pipe") || bgName.includes("pipe")) return true;
                }
                if (searchKey.includes("sum") || cleanSlug.includes("sum") || cleanTitle.includes("sum")) {
                  if (bgCode.includes("sum") || bgName.includes("sum")) return true;
                }
                if (searchKey.includes("sliding") || cleanSlug.includes("sliding") || cleanTitle.includes("sliding")) {
                  if (bgCode.includes("sliding") || bgName.includes("sliding")) return true;
                }

                // 4. Substring contains match
                return (
                  (bgCode && (searchKey.includes(bgCode) || bgCode.includes(searchKey))) ||
                  (bgName && (searchKey.includes(bgName) || bgName.includes(searchKey)))
                );
              });

              if (matchedGame?.id) {
                const isSkipped = Boolean(
                  gData.skipped ||
                  gData.status === "SKIPPED" ||
                  (Number(gData.score || 0) === 0 && (Number(gData.timeTaken || 0) === 0 || Number(gData.moves || 0) === 0))
                );
                const finalScore = isSkipped ? 0 : Math.round(Number(gData.score ?? 0));
                const finalAccuracy = isSkipped ? 0 : Math.round(Number(gData.accuracy ?? gData.score ?? 0));
                const metricsObj = {
                  ...gData,
                  score: finalScore,
                  accuracy: finalAccuracy,
                  timeTaken: Number(gData.timeTaken || gData.timeSpent || 0),
                  timeSpent: Number(gData.timeSpent || gData.timeTaken || 0),
                  status: isSkipped ? "SKIPPED" : (gData.status || "COMPLETED"),
                  skipped: isSkipped,
                };

                await prisma.gameResult.upsert({
                  where: {
                    candidateAssessmentId_gameId: {
                      candidateAssessmentId: submissionResult.attemptId,
                      gameId: matchedGame.id,
                    },
                  },
                  create: {
                    candidateAssessmentId: submissionResult.attemptId,
                    gameId: matchedGame.id,
                    score: finalScore,
                    metrics: metricsObj,
                  },
                  update: {
                    score: finalScore,
                    metrics: metricsObj,
                  },
                });
              }
            }
          }
        } catch (_bgErr) { }
      });
    }

        // Real-time notification dispatch (Asynchronous background task - zero candidate latency)
    if (submissionResult?.attemptId) {
      const attemptIdForNotify = submissionResult.attemptId;
      const percentageForNotify = submissionResult.percentage;
      global.setImmediate(async () => {
        try {
          const { notificationService } = require("../notification");
          const { prisma } = require("../../config/prisma");
          const attemptRecord = await prisma.candidateAttempt.findUnique({
            where: { id: attemptIdForNotify },
            select: {
              candidateId: true,
              assessmentId: true,
              companyId: true,
              company: {
                select: {
                  id: true,
                  name: true,
                  logoUrl: true,
                  slug: true,
                  brandColor: true,
                  accentColor: true,
                  faviconUrl: true,
                  brandTagline: true,
                  showPoweredByHireQuest: true,
                },
              },
              candidate: {
                select: {
                  firstName: true,
                  lastName: true,
                  email: true,
                },
              },
              assessment: {
                select: {
                  title: true,
                  companyId: true,
                  company: {
                    select: {
                      id: true,
                      name: true,
                      logoUrl: true,
                      slug: true,
                      brandColor: true,
                      accentColor: true,
                      faviconUrl: true,
                      brandTagline: true,
                      showPoweredByHireQuest: true,
                    },
                  },
                  createdById: true,
                  createdBy: {
                    select: {
                      companyMembers: {
                        select: {
                          companyId: true,
                          company: {
                            select: {
                              id: true,
                              name: true,
                              logoUrl: true,
                              slug: true,
                              brandColor: true,
                              accentColor: true,
                              faviconUrl: true,
                              brandTagline: true,
                              showPoweredByHireQuest: true,
                            },
                          },
                        },
                        take: 1,
                      },
                    },
                  },
                },
              },
            },
          });
          const candidateEmail = attemptRecord?.candidate?.email;
          const candidateName =
            [attemptRecord?.candidate?.firstName, attemptRecord?.candidate?.lastName]
              .filter(Boolean)
              .join(" ")
              .trim() || "Candidate";
          const assessmentTitle =
            attemptRecord?.assessment?.title || "Assessment";

          // Strict Tenant Isolation: Always resolve hiring company from Assessment / Attempt, NEVER from Candidate profile
          let hiringCompany =
            attemptRecord?.assessment?.company ||
            attemptRecord?.company ||
            attemptRecord?.assessment?.createdBy?.companyMembers?.[0]?.company ||
            null;

          const targetCompanyId =
            hiringCompany?.id ||
            attemptRecord?.assessment?.companyId ||
            attemptRecord?.companyId ||
            attemptRecord?.assessment?.createdBy?.companyMembers?.[0]?.companyId ||
            null;

          if (!hiringCompany && targetCompanyId) {
            try {
              hiringCompany = await prisma.company.findUnique({
                where: { id: targetCompanyId },
                select: {
                  id: true,
                  name: true,
                  logoUrl: true,
                  slug: true,
                  brandColor: true,
                  accentColor: true,
                  faviconUrl: true,
                  brandTagline: true,
                  showPoweredByHireQuest: true,
                },
              });
            } catch (_) {}
          }

          const companyName = hiringCompany?.name || "HireQuest";
          const resolvedCompanyId = targetCompanyId || hiringCompany?.id || null;

          if (resolvedCompanyId) {
            await notificationService.createAndSendNotification({
              companyId: resolvedCompanyId,
              title: "Assessment Completed",
              message: `${candidateName} has completed "${assessmentTitle}" (${percentageForNotify}% score).`,
              type: "ASSESSMENT",
              priority: "MEDIUM",
              link: null,
              metadata: {
                attemptId: attemptIdForNotify,
                score: percentageForNotify,
                candidateName,
                assessmentTitle,
              },
            });
          }

          // Automated Candidate Submission Acknowledgment Email
          if (candidateEmail) {
            try {
              const emailContent = buildAssessmentSubmissionEmail({
                candidateName,
                assessmentTitle,
                companyName,
                company: hiringCompany,
              });

              await sendEmail({
                to: candidateEmail,
                subject: emailContent.subject,
                text: emailContent.text,
                html: emailContent.html,
                senderName: companyName,
              });
              console.info(`[submitCandidateAttempt] Confirmation email sent successfully to ${candidateEmail} for ${assessmentTitle} (${companyName})`);
            } catch (_mailErr) {
              console.warn(`[submitCandidateAttempt] Candidate confirmation email dispatch failed for ${candidateEmail}:`, _mailErr?.message);
            }
          }
        } catch (_notifyErr) {
          console.warn("[submitCandidateAttempt] Notification dispatch notice:", _notifyErr?.message);
        }
      });
    }

    return submissionResult;
  }

  /**
   * Manual Subjective Answer Evaluation Workflow (HR / Super Admin)
   */
  async evaluateCandidateAnswer({ attemptId, attemptAnswerId, evaluationStatus, marksAwarded, evaluator }) {
    if (!evaluator || (evaluator.role !== "SUPER_ADMIN" && evaluator.role !== "HR")) {
      throw new ForbiddenError(
        "You do not have permission to evaluate this assessment attempt.",
        "ACCESS_DENIED"
      );
    }

    return attemptRepository.transaction(async (tx) => {
      const answer = await attemptRepository.findAnswerForEvaluation({ attemptAnswerId }, tx);
      if (!answer) {
        throw new NotFoundError(
          "Attempt answer was not found.",
          "ATTEMPT_ANSWER_NOT_FOUND"
        );
      }

      const attempt = answer.attempt;

      if (attemptId && attempt.id !== attemptId) {
        throw new ForbiddenError(
          "Attempt answer does not belong to the specified assessment attempt.",
          "ATTEMPT_SCOPE_MISMATCH"
        );
      }

      if (attempt.status !== "SUBMITTED") {
        throw new ConflictError(
          "Only submitted assessment attempts can be evaluated.",
          "INVALID_ATTEMPT_STATE"
        );
      }

      const question = await attemptRepository.findAttemptQuestionByAnswer({ attemptAnswerId }, tx);
      const questionMaxMarks = question ? Number(question.marks) : 100000;

      if (Number(marksAwarded) > questionMaxMarks) {
        throw new BadRequestError(
          `Awarded marks (${marksAwarded}) cannot exceed question max marks (${questionMaxMarks}).`,
          "MARKS_EXCEED_QUESTION_LIMIT"
        );
      }

      await attemptRepository.evaluateAttemptAnswer(
        {
          id: attemptAnswerId,
          evaluationStatus,
          marksAwarded: Number(marksAwarded),
        },
        tx
      );

      const answers = await attemptRepository.findAttemptAnswersForRecalculation(
        { attemptId: attempt.id },
        tx
      );

      const totalScore = answers.reduce((total, item) => total + Number(item.marksAwarded || 0), 0);
      const maximumScore = Number(attempt.assessment.maximumScore);
      const finalScore = Math.min(Math.max(totalScore, 0), maximumScore);

      const percentage = maximumScore > 0 ? (finalScore / maximumScore) * 100 : 0;
      const normalizedPercentage = Math.min(100, Math.max(0, percentage));
      const passed = finalScore >= Number(attempt.assessment.passingScore);

      await attemptRepository.updateAttemptEvaluation(
        {
          id: attempt.id,
          score: finalScore,
          percentage: Number(normalizedPercentage.toFixed(2)),
          passed,
        },
        tx
      );

      return {
        attemptId: attempt.id,
        attemptAnswerId,
        evaluationStatus,
        marksAwarded: Number(marksAwarded),
        score: finalScore,
        maximumScore,
        percentage: Number(normalizedPercentage.toFixed(2)),
        passed,
        evaluatedAt: new Date(),
      };
    });
  }

  /**
   * HR Attempt Results List Workflow (Paginated + Scoped)
   */
  /**
   * Dedicated HR Invitations List (from Invitation table)
   */
  async getHRInvitations({ query = {}, user }) {
    if (!user || (user.role !== "SUPER_ADMIN" && user.role !== "HR")) {
      throw new ForbiddenError(
        "You do not have permission to access invitations list.",
        "ACCESS_DENIED"
      );
    }

    const page = parseInt(query.page, 10) || 1;
    const limit = parseInt(query.limit, 10) || 50;
    const { status, assessmentId, search } = query;
    const skip = (page - 1) * limit;

    const where = {};
    if (user.role === "HR") {
      const userMember = await prisma.companyMember.findFirst({
        where: { userId: user.id },
        select: { companyId: true },
      });
      if (userMember?.companyId) {
        where.assessment = {
          createdBy: {
            companyMembers: {
              some: { companyId: userMember.companyId },
            },
          },
        };
      }
    }

    if (status && status !== "ALL") {
      where.status = status;
    }

    if (assessmentId && assessmentId !== "ALL") {
      where.assessmentId = assessmentId;
    }

    if (search) {
      where.candidate = {
        OR: [
          { firstName: { contains: search, mode: "insensitive" } },
          { lastName: { contains: search, mode: "insensitive" } },
          { email: { contains: search, mode: "insensitive" } },
        ],
      };
    }

    const [items, total] = await Promise.all([
      prisma.invitation.findMany({
        where,
        skip,
        take: limit,
        orderBy: { sentAt: "desc" },
        include: {
          candidate: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true,
              phoneNumber: true,
              metadata: true,
            },
          },
          assessment: {
            select: {
              id: true,
              title: true,
              durationMinutes: true,
              passingScore: true,
            },
          },
        },
      }),
      prisma.invitation.count({ where }),
    ]);

    return {
      items,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  }

  /**
   * HR Attempt Results List Workflow (Paginated + Scoped)
   */
  async getHRAttemptResults({ query = {}, user, companyId = null }) {
    if (!user || (user.role !== "SUPER_ADMIN" && user.role !== "HR")) {
      throw new ForbiddenError(
        "You do not have permission to access HR assessment results.",
        "ACCESS_DENIED"
      );
    }

    const page = parseInt(query.page, 10) || 1;
    const limit = parseInt(query.limit, 10) || 20;
    const { status, search, sortBy = "createdAt", sortOrder = "desc" } = query;
    const skip = (page - 1) * limit;

    const where = {};
    // Never include quarantined assessments in HR lists
    where.assessment = {
      isQuarantined: false,
    };

    let targetCompanyId = companyId;
    if (user.role === "HR") {
      if (targetCompanyId) {
        const member = await prisma.companyMember.findUnique({
          where: { companyId_userId: { companyId: targetCompanyId, userId: user.id } },
          select: { companyId: true },
        });
        if (!member) {
          throw new ForbiddenError(
            "You do not have permission to access HR assessment results for this company.",
            "ACCESS_DENIED"
          );
        }
      } else {
        const memberships = await prisma.companyMember.findMany({
          where: { userId: user.id },
          select: { companyId: true },
          take: 2,
        });
        if (memberships.length === 1) {
          targetCompanyId = memberships[0].companyId;
        } else {
          throw new BadRequestError(
            "Active company context (X-Company-Id header) is required to access HR assessment results.",
            "COMPANY_CONTEXT_REQUIRED"
          );
        }
      }

      if (targetCompanyId) {
        where.AND = [
          {
            OR: [
              { companyId: targetCompanyId },
              {
                companyId: null,
                assessment: {
                  OR: [
                    { companyId: targetCompanyId },
                    {
                      companyId: null,
                      createdBy: {
                        companyMembers: {
                          some: { companyId: targetCompanyId },
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        ];
      } else {
        where.assessment.createdById = user.id;
      }
    }
    if (status) {
      where.status = status;
    }
    if (search) {
      where.candidate = {
        OR: [
          { firstName: { contains: search, mode: "insensitive" } },
          { lastName: { contains: search, mode: "insensitive" } },
          { email: { contains: search, mode: "insensitive" } },
        ],
      };
    }

    const allowedSortFields = {
      startedAt: "startedAt",
      createdAt: "startedAt",
      submittedAt: "submittedAt",
      score: "score",
      percentage: "percentage",
    };
    const orderBy = {
      [allowedSortFields[sortBy] || "startedAt"]: sortOrder === "asc" ? "asc" : "desc",
    };

    const cacheKey = `${user.id}:${targetCompanyId || "all"}:${page}:${limit}:${status || ""}:${search || ""}:${sortBy}:${sortOrder}`;
    const cached = hrResultsCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }

    const [items, total] = await Promise.all([
      attemptRepository.listAttemptsForHR({ where, skip, take: limit, orderBy }),
      attemptRepository.countAttemptsForHR({ where }),
    ]);

    const result = {
      items,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };

    hrResultsCache.set(cacheKey, { data: result, expiresAt: Date.now() + HR_RESULTS_CACHE_TTL });
    return result;
  }

  /**
   * Dedicated HR Candidates List Workflow (Paginated)
   */
  async getCandidates({ query = {}, user, companyId = null }) {
    if (!user || (user.role !== "SUPER_ADMIN" && user.role !== "HR")) {
      throw new ForbiddenError(
        "You do not have permission to access candidates list.",
        "ACCESS_DENIED"
      );
    }

    let targetCompanyId = companyId;

    if (user.role !== "SUPER_ADMIN" && user?.id) {
      if (targetCompanyId) {
        const member = await prisma.companyMember.findUnique({
          where: { companyId_userId: { companyId: targetCompanyId, userId: user.id } },
          select: { companyId: true },
        });
        if (!member) {
          throw new ForbiddenError(
            "You do not have permission to access candidates for this company.",
            "ACCESS_DENIED"
          );
        }
      } else {
        const memberships = await prisma.companyMember.findMany({
          where: { userId: user.id },
          select: { companyId: true },
          take: 2,
        });
        if (memberships.length === 1) {
          targetCompanyId = memberships[0].companyId;
        } else {
          throw new BadRequestError(
            "Active company context (X-Company-Id header) is required to access candidates.",
            "COMPANY_CONTEXT_REQUIRED"
          );
        }
      }
    }

    const page = parseInt(query.page, 10) || 1;
    const limit = parseInt(query.limit, 10) || 20;
    const search = query.search;
    const skip = (page - 1) * limit;

    const where = {};
    if (targetCompanyId) {
      where.OR = [
        { companyId: targetCompanyId },
        { companyCandidates: { some: { companyId: targetCompanyId } } }
      ];
    } else {
      where.id = "no-matching-company";
    }

    if (search) {
      const searchFilter = [
        { firstName: { contains: search, mode: "insensitive" } },
        { lastName: { contains: search, mode: "insensitive" } },
        { email: { contains: search, mode: "insensitive" } },
      ];

      where.AND = [
        targetCompanyId
          ? {
              OR: [
                { companyId: targetCompanyId },
                { companyCandidates: { some: { companyId: targetCompanyId } } }
              ]
            }
          : { id: "no-matching-company" },
        { OR: searchFilter },
      ];
      delete where.OR;
    }

    const cacheKey = `${user.id}:${targetCompanyId || "none"}:${page}:${limit}:${search || ""}`;
    const cached = candidatesCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }

    const [items, total] = await Promise.all([
      attemptRepository.listCandidatesForHR({
        where,
        skip,
        take: limit,
        companyId: targetCompanyId,
      }),
      attemptRepository.countCandidatesForHR({ where }),
    ]);

    const formattedItems = items.map((item) => {
      const latestInvitation = item.invitations?.[0];
      const latestAttempt = item.attempts?.[0];

      let status = "NEW";
      if (latestInvitation && latestAttempt) {
        const invTime = new Date(latestInvitation.sentAt || 0).getTime();
        const attTime = new Date(latestAttempt.startedAt || 0).getTime();

        if (invTime > attTime) {
          status = latestInvitation.status || "INVITED";
        } else {
          status = latestAttempt.status || "NEW";
        }
      } else if (latestAttempt) {
        status = latestAttempt.status || "NEW";
      } else if (latestInvitation) {
        status = latestInvitation.status || "INVITED";
      }

      const isEmailExtraction = item.metadata?.source === "EMAIL_EXTRACTION" || item.metadata?.inbound || Boolean(item.metadata?.providerMessageId);
      const resumeFileName = item.metadata?.resumeFileName || (isEmailExtraction ? `${String(item.firstName || "Candidate").replace(/\s+/g, "_")}_Resume.pdf` : null);
      const resumeUrl = isEmailExtraction || item.metadata?.resumeFileName ? `/api/v1/candidates/${item.id}/resume` : null;

      // Scoped verification photo: Only show verification photo if candidate actually took an assessment for THIS company
      let scopedVerificationPhoto = null;
      let scopedPhotoCapturedAt = null;

      if (targetCompanyId && item.metadata?.companyVerificationPhotos?.[targetCompanyId]?.photo) {
        scopedVerificationPhoto = item.metadata.companyVerificationPhotos[targetCompanyId].photo;
        scopedPhotoCapturedAt = item.metadata.companyVerificationPhotos[targetCompanyId].capturedAt || null;
      } else if (latestAttempt && latestAttempt.status && latestAttempt.status !== "NOT_STARTED") {
        scopedVerificationPhoto = item.metadata?.verificationPhoto || null;
        scopedPhotoCapturedAt = item.metadata?.photoCapturedAt || null;
      }

      return {
        id: item.id,
        name: `${item.firstName || ""} ${item.lastName || ""}`.trim() || item.email,
        firstName: item.firstName,
        lastName: item.lastName,
        email: item.email,
        resumeExtractedEmail: item.metadata?.resumeExtractedEmail || null,
        phoneNumber: item.phoneNumber || null,
        status,
        source: item.metadata?.source || (item.metadata?.inbound ? "EMAIL_EXTRACTION" : "MANUAL"),
        skills: item.metadata?.skills || [],
        extractedSkills: item.metadata?.extractedSkills || [],
        experience: item.metadata?.totalExperienceYears || null,
        emailSubject: item.metadata?.emailSubject || null,
        emailBody: item.metadata?.emailBody || null,
        invitation: latestInvitation || null,
        attempt: latestAttempt || null,
        resumeUrl,
        resumeFileName,
        metadata: item.metadata || null,
        verificationPhoto: scopedVerificationPhoto,
        photoCapturedAt: scopedPhotoCapturedAt,
        addedDate: item.createdAt,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      };
    });

    const result = {
      items: formattedItems,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };

    candidatesCache.set(cacheKey, { data: result, expiresAt: Date.now() + CANDIDATES_CACHE_TTL });
    return result;
  }

  /**
   * Clear Candidates Cache
   */
  clearCandidatesCache() {
    candidatesCache.clear();
  }

  /**
   * HR Assessment Real-Time Analytics Dashboard Workflow
   */
  async getAssessmentDashboard({ assessmentId, query = {}, user, companyId = null }) {
    if (!user || (user.role !== "SUPER_ADMIN" && user.role !== "HR")) {
      throw new ForbiddenError(
        "You do not have permission to access assessment analytics.",
        "ACCESS_DENIED"
      );
    }

    const assessment = await prisma.assessment.findUnique({
      where: { id: assessmentId },
      select: {
        id: true,
        companyId: true,
        isQuarantined: true,
        createdById: true,
      },
    });

    if (!assessment) {
      throw new NotFoundError(
        "Assessment not found.",
        "ASSESSMENT_NOT_FOUND"
      );
    }

    if (assessment.isQuarantined && user.role !== "SUPER_ADMIN") {
      throw new ForbiddenError(
        "Assessment is temporarily quarantined under administrative review.",
        "ASSESSMENT_QUARANTINED"
      );
    }

    if (user.role !== "SUPER_ADMIN") {
      if (assessment.companyId) {
        if (!companyId || assessment.companyId !== companyId) {
          throw new ForbiddenError(
            "You do not have permission to access assessment analytics under the requested company.",
            "ACCESS_DENIED"
          );
        }
      } else {
        if (!companyId) {
          throw new BadRequestError(
            "Active company context (X-Company-Id header) is required to access assessment analytics.",
            "COMPANY_CONTEXT_REQUIRED"
          );
        }
        if (assessment.createdById) {
          const creatorMember = await prisma.companyMember.findUnique({
            where: {
              companyId_userId: {
                companyId,
                userId: assessment.createdById,
              },
            },
          });
          if (!creatorMember) {
            throw new ForbiddenError(
              "You do not have permission to access legacy assessment analytics.",
              "ACCESS_DENIED"
            );
          }
        }
      }
    }

    const analytics = await attemptRepository.getAssessmentAnalytics({
      assessmentId,
      from: query.from,
      to: query.to,
    });

    const { totalAttempts, submittedAttempts, passedAttempts, failedAttempts, scoreAggregate } = analytics;
    const completionRate = totalAttempts > 0 ? (submittedAttempts / totalAttempts) * 100 : 0;
    const passRate = submittedAttempts > 0 ? (passedAttempts / submittedAttempts) * 100 : 0;

    return {
      attempts: {
        total: totalAttempts,
        submitted: submittedAttempts,
        completionRate: Number(completionRate.toFixed(2)),
      },
      results: {
        passed: passedAttempts,
        failed: failedAttempts,
        passRate: Number(passRate.toFixed(2)),
      },
      scores: {
        average: Number(scoreAggregate._avg?.score || 0),
        averagePercentage: Number(scoreAggregate._avg?.percentage || 0),
        highest: Number(scoreAggregate._max?.score || 0),
        lowest: Number(scoreAggregate._min?.score || 0),
      },
    };
  }

  /**
   * HR Attempt Detail Review Workflow
   */
  async getHRAttemptDetail({ attemptId, user, companyId = null }) {
    if (!user || (user.role !== "SUPER_ADMIN" && user.role !== "HR")) {
      throw new ForbiddenError(
        "You do not have permission to access attempt details.",
        "ACCESS_DENIED"
      );
    }

    const attempt = await attemptRepository.findAttemptForHR({ attemptId });
    if (!attempt) {
      throw new NotFoundError(
        "Assessment attempt was not found.",
        "ATTEMPT_NOT_FOUND"
      );
    }

    if (attempt.assessment?.isQuarantined && user.role !== "SUPER_ADMIN") {
      throw new ForbiddenError(
        "Assessment is temporarily quarantined under administrative review.",
        "ASSESSMENT_QUARANTINED"
      );
    }

    if (user.role !== "SUPER_ADMIN") {
      const assessmentCompanyId = attempt.companyId || attempt.assessment?.companyId;
      if (assessmentCompanyId) {
        if (!companyId || assessmentCompanyId !== companyId) {
          throw new ForbiddenError(
            "You do not have permission to access this assessment attempt under the requested company.",
            "ACCESS_DENIED"
          );
        }
      } else {
        if (!companyId) {
          throw new BadRequestError(
            "Active company context (X-Company-Id header) is required to access attempt details.",
            "COMPANY_CONTEXT_REQUIRED"
          );
        }
        if (attempt.assessment?.createdById) {
          const creatorMember = await prisma.companyMember.findUnique({
            where: {
              companyId_userId: {
                companyId,
                userId: attempt.assessment.createdById,
              },
            },
          });
          if (!creatorMember) {
            throw new ForbiddenError(
              "You do not have permission to access this legacy assessment attempt.",
              "ACCESS_DENIED"
            );
          }
        }
      }
    }

    return attempt;
  }

  /**
   * ------------------------------------------------------------
   * Candidate Attempt Expiry & Auto-Finalization Workflow
   * ------------------------------------------------------------
   */
  /**
   * Universal Attempt Evaluator (Reuses Step 14 Evaluation Engine)
   */
  async evaluateAttempt({ attempt, tx, mode = "SUBMIT" }) {
    const fullAttempt = (await attemptRepository.findAttemptById(
      attempt.id,
      { includeQuestions: true, includeAnswers: true },
      tx
    )) || attempt;

    const questions = fullAttempt.attemptQuestions || fullAttempt.questions || [];
    const evaluations = questions.map((attemptQuestion) => ({
      attemptQuestion,
      answerId: attemptQuestion.answers?.[0]?.id,
      ...this.evaluateAttemptQuestion({ attemptQuestion }),
    }));

    const scoreObj = this.calculateAttemptScore(evaluations);
    const finalScore = scoreObj.finalScore || 0;
    const maxScore = Number(fullAttempt.maxScore || fullAttempt.assessment?.maximumScore || 100);
    const rawPercentage = maxScore > 0 ? (finalScore / maxScore) * 100 : 0;
    const percentage = Math.min(100, Math.max(0, rawPercentage));

    const passingScore = Number(fullAttempt.assessment?.passingScore || 50);
    const result = this.determineResult({ finalScore, passingScore });
    const passed = result === ATTEMPT_RESULT_STATUS.PASSED;

    return {
      score: finalScore,
      maxScore,
      percentage: Number(percentage.toFixed(2)),
      passed,
      result,
      evaluations,
      mode,
    };
  }

  async evaluateExpiredAttempt({ attempt, tx }) {
    return this.evaluateAttempt({
      attempt,
      tx,
      mode: "EXPIRY",
    });
  }

  async expireAttempt({ attemptId }) {
    return runTransaction(
      async (tx) => {
        const attempt = await attemptRepository.lockAttemptForExpiry(
          { attemptId },
          tx
        );

        if (!attempt) {
          return {
            processed: false,
            reason: "NOT_FOUND",
          };
        }

        if (attempt.status !== "IN_PROGRESS") {
          return {
            processed: false,
            reason: "ALREADY_FINALIZED",
          };
        }

        const now = new Date();

        if (now < attempt.expiresAt) {
          return {
            processed: false,
            reason: "NOT_EXPIRED",
          };
        }

        attemptFailureService.beforeExpiryEvaluation();

        const result = await this.evaluateExpiredAttempt({ attempt, tx });

        // Step 33 & 36: Persist answer-level evaluations inside the same transaction BEFORE marking EXPIRED
        if (Array.isArray(result.evaluations)) {
          for (const ev of result.evaluations) {
            if (ev.answerId) {
              await attemptRepository.evaluateAttemptAnswer(
                {
                  id: ev.answerId,
                  isCorrect: Boolean(ev.isCorrect),
                  marksAwarded: Number(ev.positiveMarks || ev.score || 0),
                  evaluationStatus: ev.status || "UNANSWERED",
                  marksAwarded: Number(ev.positiveMarks || ev.score || 0),
                },
                tx
              );
            }
          }
        }

        attemptFailureService.afterExpiryEvaluation();
        attemptFailureService.beforeExpiryCommit();

        await attemptRepository.markAttemptExpired(
          {
            attemptId: attempt.id,
            expiredAt: now,
            score: result.score,
            percentage: result.percentage,
            passed: result.passed,
          },
          tx
        );

        attemptMetrics.recordAttemptExpired();

        await attemptAuditService.recordAttemptAudit({
          event: "ATTEMPT_EXPIRED",
          attemptId: attempt.id,
          candidateId: attempt.candidateId,
          assessmentId: attempt.assessmentId,
          metadata: {
            reason: "TIME_LIMIT_REACHED",
          },
          tx,
        });

        attemptFailureService.afterExpiry();

        return {
          processed: true,
          attemptId: attempt.id,
          status: "EXPIRED",
          result,
        };
      },
      {
        maxWait: 5000,
        timeout: 10000,
      }
    );
  }

  /**
   * ------------------------------------------------------------
   * Send Interview Invitation Emails to Qualified Candidates
   * ------------------------------------------------------------
   */
  /**
   * Record Candidate Proctoring Event
   */
  async recordCandidateProctoringEvent({
    attemptId,
    candidateAssessmentId,
    candidateSession,
    token,
    type,
    metadata,
    clientAt,
  }) {
    const rawToken = token || candidateSession?.invitationToken || candidateSession?.token;
    const targetAttemptId = attemptId || candidateAssessmentId || candidateSession?.candidateAssessmentId || candidateSession?.candidateAttemptId;

    let attempt = null;
    if (targetAttemptId && !String(targetAttemptId).startsWith("att_")) {
      try {
        attempt = await attemptRepository.findAttemptById(targetAttemptId);
      } catch (_e) {}
    }

    if (!attempt && rawToken) {
      try {
        const inv = await this.findInvitationByRawToken(rawToken);
        if (inv) {
          attempt = await attemptRepository.findActiveAttemptByCandidateAndAssessment(
            inv.candidateId,
            inv.assessmentId
          );
        }
      } catch (_e) {}
    }

    if (!attempt && candidateSession) {
      const candidateId = candidateSession.candidateId || candidateSession.id;
      const assessmentId = candidateSession.assessmentId;
      if (candidateId && assessmentId) {
        try {
          attempt = await attemptRepository.findActiveAttemptByCandidateAndAssessment(
            candidateId,
            assessmentId
          );
        } catch (_e) {}
      }
    }

    if (!attempt) {
      if (targetAttemptId) {
        try {
          const db = prisma;
          attempt = await db.candidateAttempt.findUnique({
            where: { id: targetAttemptId },
            include: { assessment: true },
          });
        } catch (_e) {}
      }
    }

    if (!attempt) {
      throw new NotFoundError("Assessment attempt not found.", "ATTEMPT_NOT_FOUND");
    }

    if (candidateSession?.candidateId && attempt.candidateId && String(attempt.candidateId) !== String(candidateSession.candidateId)) {
      throw new ForbiddenError("Unauthorized to record proctoring events for this attempt.", "FORBIDDEN");
    }

    const companyId = attempt.assessment?.companyId || null;

    const validProctoringTypes = [
      "CAMERA_STARTED",
      "CAMERA_STOPPED",
      "CAMERA_PERMISSION_DENIED",
      "CAMERA_DISCONNECTED",
      "CAMERA_RECONNECTED",
      "TAB_SWITCH",
      "WINDOW_BLUR",
      "FULLSCREEN_ENTER",
      "FULLSCREEN_EXIT",
      "ASSESSMENT_STARTED",
      "ASSESSMENT_SUBMITTED",
      "FACE_NOT_DETECTED",
      "MULTIPLE_FACES_DETECTED",
      "LOOKING_AWAY",
    ];

    let sanitizedType = type;
    const finalMetadata = { ...(metadata || {}) };
    if (!validProctoringTypes.includes(sanitizedType)) {
      finalMetadata.originalType = type;
      sanitizedType = "FACE_NOT_DETECTED";
    }

    const event = await attemptRepository.createProctoringEvent({
      attemptId: attempt.id,
      candidateId: attempt.candidateId,
      assessmentId: attempt.assessmentId,
      companyId,
      type: sanitizedType,
      metadata: finalMetadata,
      clientAt: clientAt || new Date(),
    });

        if (companyId && (sanitizedType === "MULTIPLE_FACES_DETECTED" || finalMetadata?.subType === "DIFFERENT_PERSON_DETECTED")) {
      global.setImmediate(async () => {
        try {
          const { notificationService } = require("../notification");
          const candidateName = attempt.candidate?.name || attempt.candidate?.fullName || "Candidate";
          await notificationService.createAndSendNotification({
            companyId,
            title: "Proctoring Security Alert",
            message: `${candidateName} triggered a security violation: ${sanitizedType.replace(/_/g, " ")}.`,
            type: "PROCTORING",
            priority: "HIGH",
            link: `/results/${attempt.id}`,
            metadata: {
              attemptId: attempt.id,
              candidateName,
              type: sanitizedType,
            },
          });
        } catch (_notifyErr) {}
      });
    }

    return {
      success: true,
      eventId: event?.id,
      attemptId: attempt.id,
      type: sanitizedType,
      recordedAt: event?.createdAt || new Date(),
    };
  }

  async sendInterviewInvitation({
    candidates = [],
    roundName = "Technical Interview - Round 2",
    scheduledAt = null,
    meetingLink = "",
    customMessage = "",
    companyName: requestedCompanyName = null,
    interviewMode = null,
    officeAddress: requestedOfficeAddress = null,
    hrUser = null,
  }) {
    if (!Array.isArray(candidates) || candidates.length === 0) {
      throw new BadRequestError("At least one candidate must be selected for interview invitation.");
    }

    if (!scheduledAt) {
      throw new BadRequestError("Interview schedule date and time is required.");
    }

    const scheduleDateObj = new Date(scheduledAt);
    if (isNaN(scheduleDateObj.getTime())) {
      throw new BadRequestError("Invalid interview schedule date format.");
    }

    // Dynamically resolve company name and office address for sending HR
    let companyName = requestedCompanyName;
    let resolvedOfficeAddress = requestedOfficeAddress && String(requestedOfficeAddress).trim() ? String(requestedOfficeAddress).trim() : null;

    if (hrUser?.id) {
      const member = await prisma.companyMember.findFirst({
        where: { userId: hrUser.id },
        include: { company: true },
      });
      if (member?.company?.name && !companyName) {
        companyName = member.company.name;
      }
      if (member?.company && !resolvedOfficeAddress) {
        const parts = [member.company.address, member.company.city, member.company.country].filter(Boolean);
        if (parts.length > 0) resolvedOfficeAddress = parts.join(", ");
      }
    }

    // Secondary fallback: lookup assessment creator company
    if ((!companyName || !resolvedOfficeAddress) && candidates?.[0]?.assessmentTitle) {
      const sampleAssessment = await prisma.assessment.findFirst({
        where: { title: candidates[0].assessmentTitle },
        include: {
          createdBy: {
            include: {
              companyMembers: {
                include: { company: true },
              },
            },
          },
        },
      });
      if (!companyName && sampleAssessment?.createdBy?.companyMembers?.[0]?.company?.name) {
        companyName = sampleAssessment.createdBy.companyMembers[0].company.name;
      }
      if (!resolvedOfficeAddress && sampleAssessment?.createdBy?.companyMembers?.[0]?.company) {
        const c = sampleAssessment.createdBy.companyMembers[0].company;
        const parts = [c.address, c.city, c.country].filter(Boolean);
        if (parts.length > 0) resolvedOfficeAddress = parts.join(", ");
      }
    }

    if (!companyName) {
      companyName = "Hiring Team";
    }

    // Smart Auto-Detection: meetingLink present -> ONLINE, empty -> OFFLINE
    const hasMeetLink = Boolean(meetingLink && String(meetingLink).trim().length > 0);
    const isOnline =
      interviewMode === "ONLINE" ||
      (interviewMode !== "OFFLINE" && hasMeetLink);
    const effectiveMode = isOnline ? "ONLINE" : "OFFLINE";
    const cleanMeetingLink = isOnline ? String(meetingLink || "").trim() : "";
    const effectiveOfficeAddress = !isOnline
      ? (resolvedOfficeAddress || `${companyName} Corporate Office`)
      : null;

    const formattedDate = scheduleDateObj.toLocaleString("en-US", {
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });

    const sentResults = [];

    await Promise.all(
      candidates.map(async (cand) => {
        const recipientEmail = cand.email || cand.candidateEmail;
        const candidateName = cand.candidateName || cand.name || "Candidate";
        const score = cand.percentage || cand.score || 0;
        const assessmentTitle = cand.assessmentTitle || "Cognitive & Technical Assessment";

        if (!recipientEmail || typeof recipientEmail !== "string") {
          return;
        }

      const subject = `Congratulations! Invitation for ${roundName} (${isOnline ? "Online" : "In-Person"} Interview) | ${companyName}`;

      const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f8fafc; color: #1e293b; margin: 0; padding: 24px; }
    .card { max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 16px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05); }
    .header { background: linear-gradient(135deg, #0f172a 0%, #1e1b4b 100%); padding: 32px 28px; text-align: center; color: #ffffff; }
    .header h1 { margin: 0 0 6px; font-size: 24px; font-weight: 900; letter-spacing: -0.5px; text-transform: uppercase; color: #ffffff; }
    .header p { margin: 0; font-size: 13px; font-weight: 700; color: #93c5fd; letter-spacing: 0.5px; text-transform: uppercase; }
    .badge { display: inline-block; padding: 6px 14px; border-radius: 9999px; font-size: 12px; font-weight: 700; margin-top: 12px; }
    .content { padding: 32px 28px; font-size: 14px; line-height: 1.6; color: #334155; }
    .highlight-box { background: #f1f5f9; border: 1px solid #cbd5e1; border-radius: 12px; padding: 18px 20px; margin: 20px 0; }
    .btn { display: inline-block; padding: 12px 28px; background: #2563eb; color: #ffffff !important; border-radius: 10px; font-weight: 700; text-decoration: none; font-size: 14px; margin: 18px 0; box-shadow: 0 2px 4px rgba(37, 99, 235, 0.2); text-align: center; }
    .footer { padding: 20px 28px; background: #f8fafc; border-top: 1px solid #e2e8f0; font-size: 12px; color: #94a3b8; text-align: center; }
  </style>
</head>
<body>
  <div class="card">
    <div class="header">
      <h1>${companyName}</h1>
      <p>Next Round Interview Invitation</p>
      ${isOnline
        ? `<div class="badge" style="background: rgba(37, 99, 235, 0.2); border: 1px solid #3b82f6; color: #60a5fa;">ðŸ’» Online Virtual Interview</div>`
        : `<div class="badge" style="background: rgba(16, 185, 129, 0.2); border: 1px solid #10b981; color: #34d399;">ðŸ¢ In-Person Offline Interview</div>`
      }
    </div>
    <div class="content">
      <p>Dear <strong>${candidateName}</strong>,</p>
      <p>Congratulations! We are delighted to inform you that you have successfully cleared <strong>${assessmentTitle}</strong> with an outstanding score of <strong>${score}%</strong>.</p>
      <p>Based on your excellent performance, you have been shortlisted for the next stage at <strong>${companyName}</strong>: <strong>${roundName}</strong>.</p>
      
      <div class="highlight-box">
        <p style="margin: 0 0 10px; font-weight: 800; color: #0f172a; font-size: 14px;">ðŸ“… Interview Schedule Details:</p>
        <p style="margin: 4px 0;"><strong>Company:</strong> ${companyName}</p>
        <p style="margin: 4px 0;"><strong>Round:</strong> ${roundName}</p>
        <p style="margin: 4px 0;"><strong>Interview Mode:</strong> ${isOnline ? '<strong style="color: #2563eb;">ðŸ’» Online (Virtual Video Meeting)</strong>' : '<strong style="color: #059669;">ðŸ¢ Offline (In-Person at Company Office)</strong>'}</p>
        <p style="margin: 4px 0;"><strong>Date & Time:</strong> ${formattedDate}</p>
        ${isOnline && cleanMeetingLink ? `<p style="margin: 4px 0;"><strong>Meeting Platform / Link:</strong> <a href="${cleanMeetingLink}" target="_blank" style="color: #2563eb; font-weight: 700;">${cleanMeetingLink}</a></p>` : ""}
        ${!isOnline ? `<p style="margin: 4px 0;"><strong>Office Venue / Address:</strong> <span style="color: #0f172a; font-weight: 700;">${effectiveOfficeAddress}</span></p>` : ""}
      </div>

      ${isOnline ? `
      <div style="background: #eff6ff; border-left: 4px solid #3b82f6; padding: 14px 18px; border-radius: 8px; font-size: 13px; color: #1e40af; margin: 18px 0;">
        <p style="margin: 0 0 6px; font-weight: 800; font-size: 13px;">ðŸ’» Online Interview Guidelines:</p>
        <ul style="margin: 0; padding-left: 18px; line-height: 1.6;">
          <li>This is an online video interview. Please ensure you have a quiet environment and a stable internet connection.</li>
          <li>Ensure your webcam and microphone are working properly before joining.</li>
          <li>Please click the <strong>Join Interview Meeting</strong> button below 5 minutes prior to the scheduled time.</li>
        </ul>
      </div>
      ${cleanMeetingLink ? `
      <div style="text-align: center; margin: 20px 0;">
        <a href="${cleanMeetingLink}" class="btn" target="_blank">Join Interview Meeting</a>
      </div>` : ""}` : `
      <div style="background: #f0fdf4; border-left: 4px solid #10b981; padding: 14px 18px; border-radius: 8px; font-size: 13px; color: #065f46; margin: 18px 0;">
        <p style="margin: 0 0 6px; font-weight: 800; font-size: 13px;">ðŸ¢ In-Person Offline Interview Instructions:</p>
        <ul style="margin: 0; padding-left: 18px; line-height: 1.6;">
          <li>This is an <strong>in-person offline interview</strong> at our company office.</li>
          <li><strong>Reporting Venue:</strong> ${effectiveOfficeAddress}</li>
          <li>Please report to the office reception at least <strong>15 minutes before</strong> the scheduled time.</li>
          <li>Kindly carry a printed copy of your resume and a valid government-issued photo ID proof.</li>
        </ul>
      </div>`}

      ${customMessage ? `<p style="background: #fdf4ff; border-left: 3px solid #c084fc; padding: 12px 16px; border-radius: 6px; font-size: 13px; color: #581c87;"><strong>Message from ${companyName} Hiring Team:</strong><br>${customMessage}</p>` : ""}

      <p style="margin-top: 24px;">Please reply directly to this email to confirm your availability. If you require any rescheduling, kindly let us know at your earliest convenience.</p>

      <p style="margin-top: 24px; color: #64748b;">
        Best regards,<br>
        <strong>${hrUser?.name || "Recruitment Team"}</strong><br>
        <strong>${companyName}</strong>
      </p>
    </div>
    <div class="footer">
      This is an automated recruitment notification sent on behalf of ${companyName}.
    </div>
  </div>
</body>
</html>`;

      const text = `Congratulations ${candidateName}!\n\nYou have successfully cleared ${assessmentTitle} at ${companyName} with a score of ${score}%.\n\nYou are invited for ${roundName}.\nCompany: ${companyName}\nInterview Mode: ${isOnline ? "Online (Virtual Video Meeting)" : "Offline (In-Person at Company Office)"}\nScheduled Date: ${formattedDate}\n${isOnline ? `Meeting Link: ${cleanMeetingLink || "Will be shared shortly"}` : `Office Location / Venue: ${effectiveOfficeAddress}`}\n\n${isOnline ? "Online Guidelines: Please join 5 minutes early. Ensure stable internet connection, webcam, and microphone." : "Offline Instructions: Please report to the office reception 15 minutes before the scheduled time with your resume copy and photo ID."}\n\n${customMessage ? `Message from HR: ${customMessage}\n\n` : ""}Best regards,\n${hrUser?.name || "Recruitment Team"}\n${companyName}`;

      try {
        await sendEmail({
          to: recipientEmail,
          subject,
          text,
          html,
        });

        // Persist interview details in CandidateProfile metadata (Option 1)
        try {
          const profile = await prisma.candidateProfile.findFirst({
            where: { email: recipientEmail },
          });

          if (profile) {
            const existingMeta =
              profile.metadata && typeof profile.metadata === "object" ? profile.metadata : {};
            const existingInterviews = Array.isArray(existingMeta.interviews)
              ? existingMeta.interviews
              : [];
            const interviewsByAssessment =
              existingMeta.interviewsByAssessment && typeof existingMeta.interviewsByAssessment === "object"
                ? { ...existingMeta.interviewsByAssessment }
                : {};

            const interviewRecord = {
              companyName,
              roundName,
              scheduledAt: scheduleDateObj.toISOString(),
              formattedDate,
              interviewMode: effectiveMode,
              meetingLink: isOnline ? cleanMeetingLink : null,
              officeAddress: !isOnline ? effectiveOfficeAddress : null,
              customMessage: customMessage || null,
              invitedAt: new Date().toISOString(),
              invitedBy: hrUser?.name || hrUser?.email || `${companyName} HR`,
              status: "INVITED",
              assessmentTitle,
            };

            if (assessmentTitle) {
              interviewsByAssessment[assessmentTitle.trim().toLowerCase()] = interviewRecord;
              interviewsByAssessment[assessmentTitle.trim()] = interviewRecord;
            }

            await prisma.candidateProfile.update({
              where: { id: profile.id },
              data: {
                metadata: {
                  ...existingMeta,
                  latestInterview: interviewRecord,
                  interviewsByAssessment,
                  interviews: [interviewRecord, ...existingInterviews],
                },
              },
            });
          }
        } catch (dbErr) {
          console.warn("Notice: could not persist candidate interview metadata:", dbErr?.message);
        }

        sentResults.push({
          email: recipientEmail,
          name: candidateName,
          status: "SENT",
        });
      } catch (err) {
        sentResults.push({
          email: recipientEmail,
          name: candidateName,
          status: "FAILED",
          error: err.message,
        });
      }
    })
  );

    try {
      hrResultsCache.clear();
    } catch {}

    return {
      success: true,
      count: sentResults.filter((r) => r.status === "SENT").length,
      total: candidates.length,
      results: sentResults,
    };
  }
}

const attemptService = new AttemptService();
module.exports = attemptService;
module.exports.expireAttempt = attemptService.expireAttempt.bind(attemptService);

