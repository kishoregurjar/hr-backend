const { StatusCodes } = require("http-status-codes");
const { prisma } = require("../../config/prisma");
const { asyncHandler } = require("../../utils/async-handler");
const { SuccessResponse } = require("../../common/response");
const { ATTEMPT_MESSAGES, ATTEMPT_ERRORS } = require("./attempt.constants");
const assessmentRepository = require("../assessment/assessment.repository");
const attemptRepository = require("./attempt.repository");
const attemptService = require("./attempt.service");
const idempotencyService = require("../../services/idempotency.service");
const {
  toCandidateResponse,
  toInvitationResponse,
  toBulkInvitationResponse,
  toCandidateCurrentAttemptResponse,
  toCandidateAnswerResponse,
  toCandidateSubmissionResponse,
  toHRAttemptListResponse,
  toHRInvitationListResponse,
  toAssessmentAnalyticsResponse,
  toHRAttemptDetailResponse,
} = require("./attempt.dto");
const {
  UnauthorizedError,
  BadRequestError,
  NotFoundError,
  ForbiddenError,
} = require("../../common/errors");
const socketService = require("../../socket/socket.service");
const mailboxService = require("../mailbox/mailbox.service");
const logger = require("../../config/logger");
const { recordStageMetric } = require("../../config/metrics-context");
const { toPublicBrandingDTO } = require("../company/company.branding.dto");

/**
 * ==========================================================
 * Enterprise Assessment Attempt Controller
 * ==========================================================
 * Express HTTP handlers for Candidate Attempt & Invitation endpoints.
 * Placed directly at module root matching 100% Zero-Subfolder Standard.
 * ==========================================================
 */
class AttemptController {
  /**
   * Start Assessment Attempt Handler
   * POST /api/v1/attempts/:assessmentId/start
   */
  startAttempt = asyncHandler(async (req, res) => {
    let candidateId = req.user?.id || req.candidateSession?.candidateId;
    const rawToken = req.body?.token || req.body?.invitationToken || req.query?.token;
    const { assessmentId } = req.params;

    if (!candidateId && (rawToken || req.candidateSession || assessmentId)) {
      const attempt = await attemptService.startAttemptByToken({
        token: rawToken,
        candidateSession: req.candidateSession,
        assessmentId,
      });

      const responseData = toCandidateResponse(attempt);

      return SuccessResponse.send(
        res,
        {
          message: ATTEMPT_MESSAGES.CREATED || "Assessment attempt started successfully.",
          data: responseData,
        },
        StatusCodes.CREATED
      );
    }

    if (!candidateId) {
      throw new UnauthorizedError(
        "Authenticated candidate identity is required.",
        ATTEMPT_ERRORS.OWNERSHIP_REQUIRED
      );
    }

    if (!assessmentId) {
      throw new BadRequestError(
        "Assessment ID is required.",
        ATTEMPT_ERRORS.ASSESSMENT_NOT_FOUND
      );
    }

    const attempt = await attemptService.startAttempt({
      assessmentId,
      candidateId,
    });

    const responseData = toCandidateResponse(attempt);

    return SuccessResponse.send(
      res,
      {
        message: ATTEMPT_MESSAGES.CREATED || "Assessment attempt started successfully.",
        data: responseData,
      },
      StatusCodes.CREATED
    );
  });

  /**
   * Create Candidate Only Handler (No Invitation / No Email Sent)
   * POST /api/v1/candidates
   */
  createCandidate = asyncHandler(async (req, res) => {
    const { email, firstName, lastName, phoneNumber, source } = req.body || {};
    let companyId = req.companyId || req.company?.id || req.user?.companyId || null;
    if (!companyId && req.user?.id) {
      const memberships = await prisma.companyMember.findMany({
        where: { userId: req.user.id },
        select: { companyId: true },
        take: 2,
      });
      if (memberships.length === 1) {
        companyId = memberships[0].companyId;
      } else if (memberships.length > 1) {
        throw new BadRequestError(
          "Active company context (X-Company-Id header) is required when user belongs to multiple companies.",
          "COMPANY_CONTEXT_REQUIRED"
        );
      }
    }

    const candidate = await attemptService.createCandidate({
      email,
      firstName,
      lastName,
      phoneNumber,
      companyId,
      source: source || "MANUAL",
    });

    return SuccessResponse.send(
      res,
      {
        message: "Candidate created successfully.",
        data: candidate,
      },
      StatusCodes.CREATED
    );
  });

  /**
   * Single Candidate Invitation Creation Handler
   * POST /api/v1/assessments/:assessmentId/invitations
   */
  createInvitation = asyncHandler(async (req, res) => {
    const invitedByUserId = req.user?.id;
    const assessmentId = req.params?.assessmentId || req.body?.assessmentId;

    if (!assessmentId || typeof assessmentId !== "string" || !assessmentId.trim()) {
      throw new BadRequestError(
        "Assessment ID is required to create an invitation.",
        "ASSESSMENT_ID_REQUIRED"
      );
    }

    const companyId = req.companyId || req.company?.id || req.headers["x-company-id"] || null;
    const { candidateId, email, firstName, lastName, expiresAt } = req.body || {};

    const result = await attemptService.createInvitation({
      assessmentId: assessmentId.trim(),
      candidateId,
      email,
      firstName,
      lastName,
      invitedByUserId,
      companyId,
      expiresAt: expiresAt ? new Date(expiresAt) : undefined,
    });

    const response = toInvitationResponse(result.invitation);

    return SuccessResponse.send(
      res,
      {
        message: "Invitation created successfully.",
        data: response,
      },
      StatusCodes.CREATED
    );
  });

  /**
   * Bulk Create Invitations Handler
   * POST /api/v1/assessments/:assessmentId/invitations/bulk
   * HTTP 207 Multi-Status response
   */
  createBulkInvitations = asyncHandler(async (req, res) => {
    const invitedByUserId = req.user?.id;
    if (!invitedByUserId) {
      throw new UnauthorizedError(
        "Authenticated user is required.",
        "AUTHENTICATION_REQUIRED"
      );
    }

    const assessmentId = req.params?.assessmentId || req.body?.assessmentId;
    if (!assessmentId || typeof assessmentId !== "string" || !assessmentId.trim()) {
      throw new BadRequestError(
        "Assessment ID is required to create bulk invitations.",
        "ASSESSMENT_ID_REQUIRED"
      );
    }

    const companyId = req.companyId || req.company?.id || req.headers["x-company-id"] || null;
    const { candidateIds, candidates, expiresAt } = req.body || {};

    const result = await attemptService.createBulkInvitations({
      assessmentId: assessmentId.trim(),
      candidateIds,
      candidates,
      invitedByUserId,
      companyId,
      expiresAt: expiresAt ? new Date(expiresAt) : undefined,
    });

    const response = toBulkInvitationResponse(result);

    return res.status(207).json({
      success: true,
      message: "Bulk invitation processing completed.",
      data: response,
      meta: null,
    });
  });

  /**
   * Start Attempt By Invitation Token Handler
   * POST /api/v1/attempts/start-by-token
   * Passwordless Candidate Entry Point
   */
  startAttemptByToken = asyncHandler(async (req, res) => {
    const rawToken = req.body?.token || req.body?.invitationToken;
    const candidateSession = req.candidateSession;
    const verificationPhoto = req.body?.verificationPhoto || null;
    const photoCapturedAt = req.body?.photoCapturedAt || new Date().toISOString();

    const attempt = await attemptService.startAttemptByToken({
      token: rawToken,
      candidateSession,
      verificationPhoto,
      photoCapturedAt,
    });

    const companyId =
      attempt?.assessment?.companyId ||
      attempt?.assessment?.createdBy?.companyMembers?.[0]?.companyId ||
      attempt?.assessment?.createdBy?.companyMembers?.[0]?.company?.id ||
      null;

    if (companyId) {
      try {
        socketService.emitToCompany(companyId, "ATTEMPT_STARTED", {
          attemptId: attempt.id,
          assessmentId: attempt.assessmentId,
          candidateId: attempt.candidateId,
        });
      } catch (err) {
        logger.error("Failed to emit ATTEMPT_STARTED socket event", err);
      }
    }

    const response = toCandidateResponse(attempt);

    return SuccessResponse.send(
      res,
      {
        message: "Assessment attempt started successfully.",
        data: response,
      },
      StatusCodes.CREATED
    );
  });

  getCurrentAttempt = asyncHandler(async (req, res) => {
    const { token } = req.query || {};
    const candidateSession = req.candidateSession;

    const result = await attemptService.getCurrentCandidateAttempt({
      token,
      candidateSession,
    });

    if (!result) {
      return res.status(200).json({
        success: true,
        message: "No active assessment attempt found.",
        data: null,
        meta: null,
      });
    }

    if (result.expired) {
      return res.status(200).json({
        success: true,
        message: "Assessment attempt has expired.",
        data: {
          attemptId: result.attemptId,
          status: "EXPIRED",
        },
        meta: null,
      });
    }

    const response = toCandidateCurrentAttemptResponse(result.attempt);

    return res.status(200).json({
      success: true,
      message: "Current assessment attempt retrieved successfully.",
      data: response,
      meta: null,
    });
  });

  /**
   * Candidate Direct Attempt Recovery Handler
   * GET /api/v1/attempts/candidate/:attemptId
   * GET /api/v1/attempts/candidate-session/:attemptId
   */
  getCandidateAttempt = asyncHandler(async (req, res) => {
    const { attemptId } = req.params;
    if (!attemptId || typeof attemptId !== "string" || attemptId.startsWith("att_")) {
      throw new BadRequestError("Valid assessment attempt ID is required.", ATTEMPT_ERRORS.INVALID_ID);
    }

    const attempt = await attemptRepository.findAttemptById(attemptId);
    if (!attempt) {
      throw new NotFoundError("Assessment attempt not found.", ATTEMPT_ERRORS.NOT_FOUND);
    }

    const candidateSession = req.candidateSession;
    const sessionCandidateId = candidateSession?.candidateId;
    const userCandidateId = req.user?.id;
    const effectiveCandidateId = sessionCandidateId || userCandidateId;

    if (effectiveCandidateId && attempt.candidateId && String(attempt.candidateId) !== String(effectiveCandidateId)) {
      throw new ForbiddenError(
        "You are not authorized to view this assessment attempt.",
        "FORBIDDEN"
      );
    }

    const response = toCandidateResponse(attempt);
    return SuccessResponse.send(
      res,
      {
        message: "Assessment attempt retrieved successfully.",
        data: response,
      },
      StatusCodes.OK
    );
  });

  /**
   * Save Answer Handler
   * POST /api/v1/attempts/save-answer
   * Passwordless Candidate Real-Time Autosave Engine Point
   */
  saveAnswer = asyncHandler(async (req, res) => {
    const { attemptId, candidateAssessmentId, token, attemptQuestionId, questionId, selectedOptionIds, answerText, version } = req.body || {};
    const candidateSession = req.candidateSession;

    const saveStart = performance.now();
    let result;
    try {
      result = await attemptService.saveCandidateAnswer({
        candidateAssessmentId: attemptId || candidateAssessmentId || candidateSession?.candidateAssessmentId,
        token,
        candidateSession,
        attemptQuestionId,
        questionId,
        selectedOptionIds,
        answerText,
        version,
      });
    } finally {
      recordStageMetric("saveCandidateAnswerMs", performance.now() - saveStart);
    }

    return SuccessResponse.send(
      res,
      {
        message: "Answer saved successfully.",
        data: result,
      },
      StatusCodes.OK
    );
  });

  /**
   * Submit Candidate Assessment Attempt Handler
   * POST /api/v1/attempts/submit
   */
  submitAttempt = asyncHandler(async (req, res) => {
    const {
      token,
      invitationToken,
      attemptId,
      candidateAssessmentId,
      responses,
      gameResults,
      score,
    } = req.body || {};
    const candidateSession = req.candidateSession;

    const executeSubmission = async () => {
      const submitStart = performance.now();
      let result;
      try {
        result = await attemptService.submitCandidateAttempt({
          token: token || invitationToken,
          candidateAssessmentId: candidateAssessmentId || attemptId,
          attemptId: attemptId || candidateAssessmentId,
          candidateSession,
          responses,
          gameResults,
          score,
        });
      } finally {
        recordStageMetric("submitCandidateAttemptMs", performance.now() - submitStart);
      }

      const responseData = {
        attemptId: result.attemptId,
        status: result.status,
        submittedAt: result.submittedAt,
        score: result.score,
        maximumScore: result.maximumScore,
        percentage: result.percentage,
        passed: result.passed,
        correctCount: result.correctCount,
        incorrectCount: result.incorrectCount,
        unansweredCount: result.unansweredCount,
      };

      // Emit real-time update to the company (non-blocking)
      const cId = result.companyId;
      if (cId) {
        try {
          socketService.emitToCompany(cId, "ASSESSMENT_SUBMITTED", {
            attemptId: result.attemptId,
            assessmentId: result.assessmentId,
          });
        } catch (err) {
          logger.error("Failed to emit ASSESSMENT_SUBMITTED socket event", err);
        }
      } else {
        prisma.assessment.findUnique({
          where: { id: result.assessmentId || result.candidateAssessmentId || attemptId },
          select: { createdBy: { select: { companyMembers: { select: { companyId: true } } } } }
        }).then(assmt => {
          const fetchedCId = assmt?.createdBy?.companyMembers?.[0]?.companyId;
          if (fetchedCId) {
            socketService.emitToCompany(fetchedCId, "ASSESSMENT_SUBMITTED", {
              attemptId: result.attemptId,
              assessmentId: result.assessmentId,
            });
          }
        }).catch(err => logger.error("Failed to fetch companyId for socket emit", err));
      }

      return {
        statusCode: 200,
        response: {
          success: true,
          message: result.alreadySubmitted
            ? "Assessment attempt was already submitted."
            : "Assessment attempt submitted successfully.",
          data: responseData,
          meta: null,
        },
      };
    };

    if (req.idempotency?.key) {
      const idempotentResult = await idempotencyService.executeIdempotent({
        idempotencyKey: req.idempotency.key,
        execute: executeSubmission,
      });
      return res.status(idempotentResult.statusCode || 200).json(idempotentResult.response);
    }

    const directResult = await executeSubmission();
    return res.status(directResult.statusCode).json(directResult.response);
  });

  /**
   * Get Assessment Results List Handler (HR / Admin)
   * GET /api/v1/assessments/:assessmentId/results
   */
  /**
   * Record Candidate Proctoring Event Handler
   * POST /api/v1/attempts/proctoring-events
   * POST /api/v1/attempts/:attemptId/proctoring-events
   */
  recordProctoringEvent = asyncHandler(async (req, res) => {
    const { attemptId: paramAttemptId } = req.params || {};
    const {
      attemptId: bodyAttemptId,
      candidateAssessmentId,
      token,
      invitationToken,
      type,
      metadata,
      clientAt,
      timestamp,
    } = req.body || {};
    const candidateSession = req.candidateSession;

    const result = await attemptService.recordCandidateProctoringEvent({
      attemptId: paramAttemptId || bodyAttemptId || candidateAssessmentId,
      candidateAssessmentId: candidateAssessmentId || paramAttemptId || bodyAttemptId,
      candidateSession,
      token: token || invitationToken,
      type,
      metadata,
      clientAt: clientAt || timestamp,
    });

    return res.status(200).json({
      success: true,
      message: "Proctoring event recorded successfully.",
      data: result,
    });
  });

  getAssessmentResults = asyncHandler(async (req, res) => {
    const { assessmentId } = req.params;
    const companyId = req.companyId || req.company?.id || null;

    const result = await attemptService.getAssessmentResults({
      assessmentId,
      query: req.query,
      user: req.user,
      companyId,
    });

    return res.status(200).json({
      success: true,
      message: "Assessment results retrieved successfully.",
      data: result.data,
      meta: result.meta,
    });
  });

  /**
   * Get Assessment Real-Time Analytics Handler (HR / Admin)
   * GET /api/v1/assessments/:assessmentId/analytics
   */
  getAssessmentAnalytics = asyncHandler(async (req, res) => {
    const { assessmentId } = req.params;
    const companyId = req.companyId || req.company?.id || null;

    const result = await attemptService.getAssessmentAnalytics({
      assessmentId,
      user: req.user,
      companyId,
    });

    return res.status(200).json({
      success: true,
      message: "Assessment analytics retrieved successfully.",
      data: result,
      meta: null,
    });
  });

  /**
   * Get Detailed Candidate Attempt Result Handler (HR / Admin)
   * GET /api/v1/assessments/:assessmentId/results/:attemptId
   */
  getAttemptResultDetail = asyncHandler(async (req, res) => {
    const { assessmentId, attemptId } = req.params;
    const companyId = req.companyId || req.company?.id || null;

    const result = await attemptService.getAttemptResultDetail({
      assessmentId,
      attemptId,
      user: req.user,
      companyId,
    });

    return res.status(200).json({
      success: true,
      message: "Assessment attempt result retrieved successfully.",
      data: result,
      meta: null,
    });
  });

  /**
   * Send Candidate Email OTP Handler
   * POST /api/v1/attempts/candidate/send-otp
   */
  sendCandidateOtp = asyncHandler(async (req, res) => {
    const { email, invitationToken } = req.body;

    const result = await attemptService.sendCandidateOtp({
      email,
      invitationToken,
      emailService: req.app?.locals?.emailService,
      invitationRepository: req.app?.locals?.invitationRepository,
    });

    return res.status(200).json({
      success: true,
      message: "If the verification request is valid, an OTP has been sent to the candidate email.",
      data: {
        cooldownSeconds: result.cooldownSeconds,
        expiresAt: result.expiresAt,
      },
      meta: null,
    });
  });

  /**
   * Verify Candidate Email OTP Handler
   * POST /api/v1/attempts/candidate/verify-otp
   */
  verifyCandidateOtp = asyncHandler(async (req, res) => {
    const { email, otp, invitationToken } = req.body;

    const result = await attemptService.verifyCandidateOtp({
      email,
      otp,
      invitationToken,
      invitationRepository: req.app?.locals?.invitationRepository,
    });

    return res.status(200).json({
      success: true,
      message: "Candidate email verified successfully.",
      data: {
        verified: result.verified,
        candidateAccessToken: result.candidateAccessToken,
        candidateAssessmentId: result.candidateAssessmentId,
        assessmentId: result.assessmentId,
        expiresAt: result.expiresAt,
        verifiedAt: result.verifiedAt,
      },
      meta: null,
    });
  });

  /**
   * Verify Candidate Invitation Handler (Passwordless Entrance)
   * GET /api/v1/invitations/verify/:token
   */
  verifyInvitation = asyncHandler(async (req, res) => {
    const rawToken = req.params.token || req.body?.token || req.query?.token;
    const invitation = await attemptService.findInvitationByRawToken(rawToken, undefined, { rejectUsed: false });

    // 1. Authoritative company from assessment creator's companyMember or games config (Source of Truth)
    let company =
      invitation.assessment?.createdBy?.companyMembers?.[0]?.company ||
      null;

    if (!company) {
      const savedCompanyId = invitation.assessment?.games?.find(g => g.config?.companyId)?.config?.companyId;
      if (savedCompanyId) {
        try {
          company = await prisma.company.findUnique({
            where: { id: savedCompanyId },
            select: { id: true, name: true, logoUrl: true, slug: true, brandColor: true, accentColor: true, faviconUrl: true, brandTagline: true, showPoweredByHireQuest: true },
          });
        } catch (_) {}
      }
    }

    if (!company && invitation.assessment?.createdById) {
      const creatorMembers = await prisma.companyMember.findMany({
        where: { userId: invitation.assessment.createdById },
        select: { company: { select: { id: true, name: true, logoUrl: true, slug: true, brandColor: true, accentColor: true, faviconUrl: true, brandTagline: true, showPoweredByHireQuest: true } } },
        take: 2,
      });
      if (creatorMembers.length === 1 && creatorMembers[0]?.company) {
        company = creatorMembers[0].company;
      }
    }

    if (!company && invitation.assessmentId) {
      const assmt = await prisma.assessment.findUnique({
        where: { id: invitation.assessmentId },
        select: {
          createdById: true,
          createdBy: {
            select: {
              companyMembers: {
                select: {
                  company: { select: { id: true, name: true, logoUrl: true, slug: true, brandColor: true, accentColor: true, faviconUrl: true, brandTagline: true, showPoweredByHireQuest: true } },
                },
              },
            },
          },
        },
      });
      company = assmt?.createdBy?.companyMembers?.[0]?.company || null;
      if (!company && assmt?.createdById) {
        const creatorMembers = await prisma.companyMember.findMany({
          where: { userId: assmt.createdById },
          select: { company: { select: { id: true, name: true, logoUrl: true, slug: true, brandColor: true, accentColor: true, faviconUrl: true, brandTagline: true, showPoweredByHireQuest: true } } },
          take: 2,
        });
        if (creatorMembers.length === 1 && creatorMembers[0]?.company) {
          company = creatorMembers[0].company;
        }
      }
    }

    // Fallback to candidate's legacy company
    if (!company && invitation.candidate?.company) {
      company = invitation.candidate.company;
    }
    if (invitation.assessment) {
      await attemptService.enrichAssessmentWithCompanyGameConfig(invitation.assessment, company?.id);
    }

    const companyName = company?.name || null;
    const companyLogo = company?.logoUrl || null;
    const branding = toPublicBrandingDTO(company);

    let candidateAttempt = null;
    if (invitation.assessmentId && invitation.candidateId) {
      try {
        candidateAttempt = await prisma.candidateAttempt.findFirst({
          where: {
            assessmentId: invitation.assessmentId,
            candidateId: invitation.candidateId,
          },
          orderBy: { startedAt: "desc" },
          select: {
            id: true,
            status: true,
            score: true,
            maxScore: true,
            percentage: true,
            result: true,
            startedAt: true,
            submittedAt: true,
          },
        });
      } catch (err) {
        const sanitizedError = err?.message
          ? err.message.split(/[\r\n]+/)[0].trim().slice(0, 300)
          : undefined;

        logger.warn({
          event: "VERIFY_INVITATION_ATTEMPT_FETCH_FAILED",
          code: err?.code,
          errorName: err?.name,
          error: sanitizedError,
        });
      }
    }

    return res.status(200).json({
      success: true,
      message: "Invitation verified successfully.",
      data: {
        id: invitation.id,
        token: rawToken,
        status: invitation.status,
        expiresAt: invitation.expiresAt,
        isExpired: invitation.expiresAt <= new Date(),
        attempt: candidateAttempt,
        submittedAt: candidateAttempt?.submittedAt || null,
        assessmentId: invitation.assessmentId,
        candidateId: invitation.candidateId,
        companyName,
        companyLogo,
        branding,
        company,
        assessment: {
          ...invitation.assessment,
          companyName,
          companyLogo,
          company,
        },
        candidate: {
          ...invitation.candidate,
          companyName,
          companyLogo,
          company,
        },
      },
      meta: null,
    });
  });

  /**
   * Evaluate Candidate Subjective Answer Handler (HR / Super Admin)
   * POST /api/v1/attempts/:attemptId/evaluate-answer
   */
  evaluateAnswer = asyncHandler(async (req, res) => {
    const { attemptId } = req.params;
    const { attemptAnswerId, evaluationStatus, marksAwarded } = req.body;
    const evaluator = req.user;

    const result = await attemptService.evaluateCandidateAnswer({
      attemptId,
      attemptAnswerId,
      evaluationStatus,
      marksAwarded,
      evaluator,
    });

    return SuccessResponse.send(
      res,
      {
        message: "Assessment answer evaluated successfully.",
        data: result,
      },
      StatusCodes.OK
    );
  });

  /**
   * Get HR Assessment Results List Handler
   * GET /api/v1/attempts
   */
  /**
   * Get HR Invitations List Handler
   * GET /api/v1/invitations
   */
  getHRInvitations = asyncHandler(async (req, res) => {
    const result = await attemptService.getHRInvitations({
      query: req.query,
      user: req.user,
    });

    return SuccessResponse.send(
      res,
      {
        message: "Invitations retrieved successfully.",
        data: result.items.map(toHRInvitationListResponse),
        meta: result.pagination,
      },
      StatusCodes.OK
    );
  });

  getHRAttemptResults = asyncHandler(async (req, res) => {
    const companyId = req.companyId || req.company?.id || null;
    const result = await attemptService.getHRAttemptResults({
      query: req.query,
      user: req.user,
      companyId,
    });

    return SuccessResponse.send(
      res,
      {
        message: "Assessment results retrieved successfully.",
        data: result.items.map(toHRAttemptListResponse),
        meta: result.pagination,
      },
      StatusCodes.OK
    );
  });

  /**
   * Get HR Candidates List Handler
   * GET /api/v1/candidates
   */
  getCandidates = asyncHandler(async (req, res) => {
    let companyId =
      req.companyId ||
      req.company?.id ||
      req.user?.companyId ||
      null;

    if (!companyId && req.user?.id) {
      if (req.user.role === "SUPER_ADMIN") {
        // Super admin may view candidates without mandatory company context
      } else {
        const memberships = await prisma.companyMember.findMany({
          where: { userId: req.user.id },
          select: { companyId: true },
          take: 2,
        });
        if (memberships.length === 1) {
          companyId = memberships[0].companyId;
        } else {
          throw new BadRequestError(
            "Active company context (X-Company-Id header) is required to view candidates.",
            "COMPANY_CONTEXT_REQUIRED"
          );
        }
      }
    }

    const result = await attemptService.getCandidates({
      query: req.query,
      user: req.user,
      companyId,
    });

    return SuccessResponse.send(
      res,
      {
        message: "Candidates list retrieved successfully.",
        data: result.items,
        meta: result.pagination,
      },
      StatusCodes.OK
    );
  });

  /**
   * Get Assessment Dashboard Real-Time Analytics Handler
   * GET /api/v1/attempts/assessments/:assessmentId/analytics
   */
  getAssessmentAnalytics = asyncHandler(async (req, res) => {
    const { assessmentId } = req.params;
    const companyId = req.companyId || req.company?.id || null;
    const result = await attemptService.getAssessmentDashboard({
      assessmentId,
      query: req.query,
      user: req.user,
      companyId,
    });

    return SuccessResponse.send(
      res,
      {
        message: "Assessment analytics retrieved successfully.",
        data: toAssessmentAnalyticsResponse(result),
      },
      StatusCodes.OK
    );
  });

  /**
   * Get Detailed Attempt for HR Review Handler
   * GET /api/v1/attempts/:attemptId
   */
  getHRAttemptDetail = asyncHandler(async (req, res) => {
    const { attemptId } = req.params;
    const companyId = req.companyId || req.company?.id || null;
    const attempt = await attemptService.getHRAttemptDetail({
      attemptId,
      user: req.user,
      companyId,
    });

    return SuccessResponse.send(
      res,
      {
        message: "Assessment attempt detail retrieved successfully.",
        data: toHRAttemptDetailResponse(attempt),
      },
      StatusCodes.OK
    );
  });

  /**
   * Send Interview Invitations to Qualified Candidates
   * POST /api/v1/results/send-interview-invite
   */
  /**
   * Stream Candidate Resume On-Demand Handler (Zero Disk Storage)
   * GET /api/v1/candidates/:candidateId/resume
   */
  streamCandidateResume = asyncHandler(async (req, res) => {
    const { candidateId } = req.params;
    const user = req.user;
    const companyId = req.companyId || req.company?.id || req.user?.companyId || null;

    const { buffer, fileName, mimeType } = await mailboxService.getCandidateResumeStream({
      candidateId,
      user,
      companyId,
    });

    res.setHeader("Content-Type", mimeType);
    res.setHeader(
      "Content-Disposition",
      `inline; filename="${encodeURIComponent(fileName)}"`
    );
    res.setHeader("Content-Length", buffer.length);
    res.setHeader("Cache-Control", "private, max-age=3600");
    return res.end(buffer);
  });

  sendInterviewInvite = asyncHandler(async (req, res) => {
    const hrUser = req.user;
    const {
      candidates,
      roundName,
      scheduledAt,
      meetingLink,
      customMessage,
      companyName,
      interviewMode,
      officeAddress,
    } = req.body || {};

    const result = await attemptService.sendInterviewInvitation({
      candidates,
      roundName,
      scheduledAt,
      meetingLink,
      customMessage,
      companyName,
      interviewMode,
      officeAddress,
      hrUser,
    });

    return SuccessResponse.send(
      res,
      {
        message: `Interview invitation emails dispatched to ${result.count} candidate(s).`,
        data: result,
      },
      StatusCodes.OK
    );
  });
}

const attemptController = new AttemptController();
module.exports = attemptController;
module.exports.sendCandidateOtpController = attemptController.sendCandidateOtp.bind(attemptController);
module.exports.verifyCandidateOtpController = attemptController.verifyCandidateOtp.bind(attemptController);
module.exports.evaluateAnswerController = attemptController.evaluateAnswer.bind(attemptController);
module.exports.getHRInvitationsController = attemptController.getHRInvitations.bind(attemptController);
module.exports.getHRAttemptResultsController = attemptController.getHRAttemptResults.bind(attemptController);
module.exports.getAssessmentAnalyticsController = attemptController.getAssessmentAnalytics.bind(attemptController);
module.exports.getHRAttemptDetailController = attemptController.getHRAttemptDetail.bind(attemptController);

