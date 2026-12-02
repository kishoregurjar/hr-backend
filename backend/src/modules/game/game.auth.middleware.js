"use strict";

const requireAuth = require("../../middleware/requireAuth");
const { requireCandidateVerification } = require("../attempt/attempt.session.middleware");

const JWT_SHAPE_REGEX = /^[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+$/;

const attachCandidateUser = (req) => {
  if (!req.user && req.candidateSession?.candidateId) {
    req.user = { id: req.candidateSession.candidateId };
  }
};

/**
 * Dual auth guard supporting Candidate verification sessions (vs_/inv_ tokens)
 * and HR/Admin JWT Bearer/cookie sessions without redundant DB lookups on JWTs.
 */
const gameAuthGuard = async (req, res, next) => {
  const authHeader = req.headers?.authorization;
  const bearerToken =
    typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : null;

  // Fast path for standard 3-segment JWTs or auth cookies without vs_/inv_ token
  const looksLikeJwt =
    (bearerToken && JWT_SHAPE_REGEX.test(bearerToken) && !bearerToken.startsWith("vs_") && !bearerToken.startsWith("inv_")) ||
    (!bearerToken && Boolean(req.cookies?.accessToken));

  if (looksLikeJwt) {
    try {
      return await requireAuth(req, res, (authErr) => {
        if (!authErr) return next();
        return requireCandidateVerification(req, res, (candErr) => {
          if (!candErr) {
            attachCandidateUser(req);
            return next();
          }
          return next(authErr);
        });
      });
    } catch (_e) {
      return requireCandidateVerification(req, res, next);
    }
  }

  try {
    return await requireCandidateVerification(req, res, (err) => {
      if (!err) {
        attachCandidateUser(req);
        return next();
      }
      return requireAuth(req, res, next);
    });
  } catch (_e) {
    return requireAuth(req, res, next);
  }
};

module.exports = {
  gameAuthGuard,
};
