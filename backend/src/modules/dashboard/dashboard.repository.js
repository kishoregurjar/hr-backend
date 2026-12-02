"use strict";

const { prisma } = require("../../config/prisma");

const sumGroupedCounts = (rows, targetStatus = null) =>
  rows.reduce((sum, row) => {
    const count = row?._count?._all ?? 0;
    return targetStatus === null || row.status === targetStatus ? sum + count : sum;
  }, 0);

/**
 * Get aggregated dashboard statistics using 2 parallel query waves + SQL groupBy
 */
async function getDashboardOverviewData({ userId, companyId }, db = prisma) {
  // Wave 1: Fetch independent tenant & user datasets concurrently
  const [userAssessments, userMailbox, totalCandidates, recentCandidates] = await Promise.all([
    companyId
      ? db.assessment.findMany({
          where: {
            isQuarantined: false,
            OR: [
              { companyId },
              {
                companyId: null,
                createdBy: {
                  companyMembers: {
                    some: { companyId },
                  },
                },
              },
            ],
          },
          select: { id: true, status: true },
        })
      : [],

    userId
      ? db.userMailbox.findUnique({
          where: { userId },
          select: {
            email: true,
            isSyncActive: true,
            lastSyncedAt: true,
            lastError: true,
          },
        })
      : null,

    companyId
      ? db.candidateProfile.count({
          where: {
            OR: [
              { companyId },
              { companyCandidates: { some: { companyId } } },
            ],
          },
        })
      : 0,

    companyId
      ? db.candidateProfile.findMany({
          where: {
            OR: [
              { companyId },
              { companyCandidates: { some: { companyId } } },
            ],
          },
          take: 5,
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phoneNumber: true,
            createdAt: true,
          },
        })
      : [],
  ]);

  const assessmentIds = userAssessments.map((a) => a.id);
  const totalAssessments = userAssessments.length;
  const activeAssessments = userAssessments.filter(
    (a) => a.status === "ACTIVE" || a.status === "PUBLISHED"
  ).length;

  // Wave 2: Aggregate invitation & attempt status counts in single groupBy queries
  const [parsedResumesCount, invitationCounts, attemptCounts] = await Promise.all([
    userMailbox?.email
      ? db.inboundEmailEvent.count({
          where: {
            recipientEmail: userMailbox.email,
            status: "COMPLETED",
          },
        })
      : 0,

    assessmentIds.length > 0
      ? db.invitation.groupBy({
          by: ["status"],
          where: { assessmentId: { in: assessmentIds } },
          _count: { _all: true },
        })
      : [],

    assessmentIds.length > 0
      ? db.candidateAttempt.groupBy({
          by: ["status"],
          where: { assessmentId: { in: assessmentIds } },
          _count: { _all: true },
        })
      : [],
  ]);

  const totalInvitations = sumGroupedCounts(invitationCounts);
  const pendingInvitations = sumGroupedCounts(invitationCounts, "PENDING");
  const completedInvitations = sumGroupedCounts(invitationCounts, "COMPLETED");

  const totalAttempts = sumGroupedCounts(attemptCounts);
  const inProgressAttempts = sumGroupedCounts(attemptCounts, "IN_PROGRESS");
  const submittedAttempts = sumGroupedCounts(attemptCounts, "SUBMITTED");

  return {
    candidates: {
      total: totalCandidates,
      parsedFromEmail: parsedResumesCount,
    },
    assessments: {
      total: totalAssessments,
      active: activeAssessments,
    },
    invitations: {
      total: totalInvitations,
      pending: pendingInvitations,
      completed: completedInvitations,
    },
    attempts: {
      total: totalAttempts,
      inProgress: inProgressAttempts,
      submitted: submittedAttempts,
    },
    mailbox: {
      isConnected: Boolean(userMailbox && userMailbox.email),
      email: userMailbox?.email || null,
      isSyncActive: userMailbox?.isSyncActive || false,
      lastSyncedAt: userMailbox?.lastSyncedAt || null,
      lastError: userMailbox?.lastError || null,
    },
    recentCandidates,
  };
}

module.exports = {
  getDashboardOverviewData,
};

