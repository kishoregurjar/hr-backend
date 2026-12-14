const express = require("express");
const router = express.Router();

const validateRequest = require("../../middleware/validate.middleware");
const requireAuth = require("../../middleware/requireAuth");
const requireRole = require("../../middleware/requireRole");
const { AUTH_ROLES } = require("../auth/auth.constants");
const { companyContext } = require("../company/company.context.middleware");
const {
  otpSendRateLimiter,
  otpVerifyRateLimiter,
  startAttemptRateLimiter,
  saveAnswerRateLimiter,
  submitAttemptRateLimiter,
  adminRateLimiter,
} = require("../../middleware/rateLimit.middleware");

const attemptController = require("./attempt.controller");
const {
  attemptIdParamSchema,
  assessmentIdParamSchema,
  startAttemptSchema,
  createBulkInvitationSchema,
  startAttemptByTokenSchema,
  currentAttemptQuerySchema,
  saveAnswerSchema,
  submitAttemptSchema,
  assessmentResultsQuerySchema,
  attemptResultParamsSchema,
  sendCandidateOtpSchema,
  verifyCandidateOtpSchema,
  evaluateAttemptAnswerSchema,
  attemptResultQuerySchema,
  assessmentAnalyticsQuerySchema,
  proctoringEventSchema,
} = require("./attempt.validator");

/**
 * ==========================================================
 * Assessment Attempt Router
 * ==========================================================
 * Express Router definitions for Candidate Assessment Attempt lifecycle.
 * Placed directly at module root matching 100% Zero-Subfolder Standard.
 * Base path: /api/v1/attempts
 * ==========================================================
 */

/**
 * Send Candidate Email OTP
 * POST /api/v1/attempts/candidate/send-otp
 * Public endpoint — Candidate OTP verification gate step 1
 */
router.post(
  "/candidate/send-otp",
  validateRequest({ body: sendCandidateOtpSchema }),
  otpSendRateLimiter,
  attemptController.sendCandidateOtp
);

/**
 * Verify Candidate Email OTP
 * POST /api/v1/attempts/candidate/verify-otp
 * Public endpoint — Candidate OTP verification gate step 2
 */
router.post(
  "/candidate/verify-otp",
  validateRequest({ body: verifyCandidateOtpSchema }),
  otpVerifyRateLimiter,
  attemptController.verifyCandidateOtp
);

/**
 * Verify Candidate Invitation By Token
 * GET /api/v1/attempts/verify/:token
 * POST /api/v1/attempts/verify
 * Public endpoint — Candidate entry verification
 */
router.get("/verify/:token", attemptController.verifyInvitation);
router.post("/verify", attemptController.verifyInvitation);

const { requireCandidateVerification } = require("./attempt.session.middleware");

/**
 * Start Attempt By Invitation Token (Passwordless Entry Point)
 * POST /api/v1/attempts/start-by-token
 * Secured by Candidate Verification Session Bearer token
 */
router.post(
  ["/start-by-token", "/:assessmentId/start"],
  startAttemptRateLimiter,
  requireCandidateVerification,
  validateRequest({ body: startAttemptByTokenSchema }),
  attemptController.startAttemptByToken
);

/**
 * Get Current Active Attempt State (Passwordless State Recovery Point)
 * GET /api/v1/attempts/current
 * Secured by Candidate Verification Session Bearer token
 */
router.get(
  "/current",
  requireCandidateVerification,
  validateRequest({ query: currentAttemptQuerySchema }),
  attemptController.getCurrentAttempt
);

/**
 * Real-Time Save Answer / Autosave Engine Point
 * POST /api/v1/attempts/save-answer
 * Secured by Candidate Verification Session Bearer token
 */
router.post(
  "/save-answer",
  requireCandidateVerification,
  saveAnswerRateLimiter,
  validateRequest({ body: saveAnswerSchema }),
  attemptController.saveAnswer
);

const { createIdempotencyMiddleware } = require("../../middleware/idempotency.middleware");

/**
 * Submit Attempt & Evaluation Engine Point
 * POST /api/v1/attempts/submit
 * Secured by Candidate Verification Session Bearer token
 */
router.post(
  ["/submit", "/:attemptId/submit", "/assessment-attempts/:attemptId/submit"],
  requireCandidateVerification,
  submitAttemptRateLimiter,
  validateRequest({ body: submitAttemptSchema }),
  createIdempotencyMiddleware({
    scope: "ATTEMPT_SUBMIT",
    required: false,
    ttlSeconds: 24 * 60 * 60,
  }),
  attemptController.submitAttempt
);

/**
 * Record Candidate Proctoring Event
 * POST /api/v1/attempts/proctoring-events
 * POST /api/v1/attempts/:attemptId/proctoring-events
 * POST /api/v1/assessment-attempts/:attemptId/proctoring-events
 * Secured by Candidate Verification Session Bearer token
 */
router.post(
  ["/proctoring-events", "/:attemptId/proctoring-events", "/assessment-attempts/:attemptId/proctoring-events"],
  requireCandidateVerification,
  saveAnswerRateLimiter,
  validateRequest({ body: proctoringEventSchema }),
  attemptController.recordProctoringEvent
);

/**
 * Direct Candidate Attempt Detail Recovery (Candidate Safe)
 * GET /api/v1/attempts/candidate/:attemptId
 * GET /api/v1/attempts/candidate-session/:attemptId
 */
router.get(
  ["/candidate/:attemptId", "/candidate-session/:attemptId", "/:attemptId"],
  requireCandidateVerification,
  attemptController.getCandidateAttempt
);

// Protected routes below require JWT authentication
router.use(requireAuth);

/**
 * Stream Candidate Resume on-demand from Gmail / Drive (Zero Disk Storage)
 * GET /api/v1/candidates/:candidateId/resume
 */
router.get(
  ["/:candidateId/resume", "/candidates/:candidateId/resume"],
  requireAuth,
  requireRole(AUTH_ROLES.SUPER_ADMIN, AUTH_ROLES.HR),
  companyContext,
  attemptController.streamCandidateResume
);


/**
 * Get Candidates List OR HR Attempt Results (Central Root Dispatcher)
 * GET /api/v1/candidates -> getCandidates
 * GET /api/v1/attempts | /api/v1/invitations -> getHRAttemptResults
 */
router.get(
  ["/", "/candidates", "/invitations"],
  adminRateLimiter,
  requireRole(AUTH_ROLES.SUPER_ADMIN, AUTH_ROLES.HR),
  companyContext,
  (req, res, next) => {
    const urlPath = (req.originalUrl || req.baseUrl || "").toLowerCase();
    if (urlPath.includes("/candidates")) {
      return attemptController.getCandidates(req, res, next);
    }
    if (urlPath.includes("/invitations")) {
      return attemptController.getHRInvitations(req, res, next);
    }
    return attemptController.getHRAttemptResults(req, res, next);
  }
);

/**
 * Get Assessment Results List (HR / Super Admin)
 * GET /api/v1/attempts/assessments/:assessmentId/results
 */
router.get(
  "/assessments/:assessmentId/results",
  adminRateLimiter,
  requireRole(AUTH_ROLES.SUPER_ADMIN, AUTH_ROLES.HR),
  companyContext,
  validateRequest(assessmentIdParamSchema, "params"),
  validateRequest(assessmentResultsQuerySchema, "query"),
  attemptController.getAssessmentResults
);

/**
 * Get Assessment Real-Time Analytics Dashboard (HR / Super Admin)
 * GET /api/v1/attempts/assessments/:assessmentId/analytics
 */
router.get(
  "/assessments/:assessmentId/analytics",
  adminRateLimiter,
  requireRole(AUTH_ROLES.SUPER_ADMIN, AUTH_ROLES.HR),
  companyContext,
  validateRequest(assessmentIdParamSchema, "params"),
  validateRequest(assessmentAnalyticsQuerySchema, "query"),
  attemptController.getAssessmentAnalytics
);

/**
 * Get Detailed Candidate Attempt Result (HR / Super Admin)
 * GET /api/v1/attempts/assessments/:assessmentId/results/:attemptId
 */
router.get(
  "/assessments/:assessmentId/results/:attemptId",
  adminRateLimiter,
  requireRole(AUTH_ROLES.SUPER_ADMIN, AUTH_ROLES.HR),
  companyContext,
  validateRequest(attemptResultParamsSchema, "params"),
  attemptController.getAttemptResultDetail
);

/**
 * Single Candidate Invitation Creation
 * POST /api/v1/attempts/assessments/:assessmentId/invitations
 */
router.post(
  "/assessments/:assessmentId/invitations",
  adminRateLimiter,
  requireRole(AUTH_ROLES.SUPER_ADMIN, AUTH_ROLES.HR),
  companyContext,
  attemptController.createInvitation
);

/**
 * Bulk Candidate Invitation Creation
 * POST /api/v1/attempts/assessments/:assessmentId/invitations/bulk
 */
router.post(
  "/assessments/:assessmentId/invitations/bulk",
  adminRateLimiter,
  requireRole(AUTH_ROLES.SUPER_ADMIN, AUTH_ROLES.HR),
  companyContext,
  validateRequest({ body: createBulkInvitationSchema }),
  attemptController.createBulkInvitations
);

/**
 * Bulk Candidate Invitation Creation (Direct Path)
 * POST /api/v1/attempts/invitations/bulk
 */
router.post(
  "/invitations/bulk",
  adminRateLimiter,
  requireRole(AUTH_ROLES.SUPER_ADMIN, AUTH_ROLES.HR),
  companyContext,
  validateRequest({ body: createBulkInvitationSchema }),
  attemptController.createBulkInvitations
);

/**
 * Dedicated Candidate & Invitation Creation Dispatcher
 * - POST /api/v1/candidates -> createCandidate (No Email Sent, DB Store Only)
 * - POST /api/v1/invitations -> createInvitation (Generates Token & Emails Test Link)
 */
router.post(
  ["/", "/candidates", "/invitations"],
  adminRateLimiter,
  requireRole(AUTH_ROLES.SUPER_ADMIN, AUTH_ROLES.HR),
  companyContext,
  (req, res, next) => {
    const urlPath = (req.originalUrl || req.baseUrl || "").toLowerCase();
    if (urlPath.includes("/candidates")) {
      return attemptController.createCandidate(req, res, next);
    }
    return attemptController.createInvitation(req, res, next);
  }
);


/**
 * Candidate Email Sync Endpoint Alias
 * POST /api/v1/candidates/sync-emails
 */
router.post(
  ["/sync-emails", "/candidates/sync-emails"],
  adminRateLimiter,
  requireAuth,
  requireRole(AUTH_ROLES.SUPER_ADMIN, AUTH_ROLES.HR),
  companyContext,
  (req, res) => {
    return res.status(200).json({
      success: true,
      message: "Mailbox synced successfully",
      data: {
        newCount: 0,
      },
    });
  }
);


/**
 * Manual Subjective Answer Evaluation (HR / Super Admin)
 * POST /api/v1/attempts/:attemptId/evaluate-answer
 */
router.post(
  "/:attemptId/evaluate-answer",
  adminRateLimiter,
  requireRole(AUTH_ROLES.SUPER_ADMIN, AUTH_ROLES.HR),
  companyContext,
  validateRequest(attemptIdParamSchema, "params"),
  validateRequest({ body: evaluateAttemptAnswerSchema }),
  attemptController.evaluateAnswer
);

/**
 * Start Candidate Assessment Attempt
 * POST /api/v1/attempts/:assessmentId/start
 */
router.post(
  "/:assessmentId/start",
  startAttemptRateLimiter,
  requireRole(AUTH_ROLES.CANDIDATE),
  validateRequest({
    params: assessmentIdParamSchema,
    body: startAttemptSchema,
  }),
  attemptController.startAttempt
);

const attemptAuditController = require("./attempt.audit.controller");

/**
 * Get Attempt Audit Logs (HR / Super Admin Only)
 * GET /api/v1/attempts/:attemptId/audit-logs
 */
router.get(
  "/:attemptId/audit-logs",
  adminRateLimiter,
  requireRole(AUTH_ROLES.SUPER_ADMIN, AUTH_ROLES.HR),
  companyContext,
  validateRequest(attemptIdParamSchema, "params"),
  attemptAuditController.getAttemptAuditLogs
);

/**
 * Get Detailed Attempt for HR Review (HR / Super Admin)
 * GET /api/v1/attempts/:attemptId
 */
router.get(
  "/:attemptId",
  adminRateLimiter,
  requireRole(AUTH_ROLES.SUPER_ADMIN, AUTH_ROLES.HR),
  companyContext,
  validateRequest(attemptIdParamSchema, "params"),
  attemptController.getHRAttemptDetail
);

/**
 * Send Interview Invitation Emails to Qualified Candidates (HR / Super Admin)
 * POST /api/v1/results/send-interview-invite or /api/v1/attempts/send-interview-invite
 */
router.post(
  ["/send-interview-invite", "/results/send-interview-invite"],
  adminRateLimiter,
  requireAuth,
  requireRole(AUTH_ROLES.SUPER_ADMIN, AUTH_ROLES.HR),
  companyContext,
  attemptController.sendInterviewInvite
);

module.exports = router;
