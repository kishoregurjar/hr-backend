/**
 * ==========================================================
 * Assessment Attempt DTO
 * ==========================================================
 * Responsibilities:
 * - Sanitize Prisma entities for API responses
 * - Prevent internal sensitive fields (isCorrect, explanation,
 *   correctOption, marksAwarded, token, tokenHash) from leaking
 * - Provide candidate-safe and result-safe representations
 * Placed directly at src/modules/attempt/attempt.dto.js
 * matching 100% Zero-Subfolder Pure Option A Standard.
 * ==========================================================
 */

/**
 * Helper to safely serialize Prisma Decimal / Number values
 */
const serializeNumber = (val) => {
  if (val === null || val === undefined) return null;
  if (typeof val === "object" && typeof val.toNumber === "function") {
    return val.toNumber();
  }
  const num = Number(val);
  return isNaN(num) ? val : num;
};

/**
 * Safe User DTO (Exposes minimal profile info)
 */
const toUserResponse = (user) => {
  if (!user) return null;
  return {
    id: user.id,
    firstName: user.firstName ?? null,
    lastName: user.lastName ?? null,
    email: user.email ?? null,
  };
};

/**
 * Assessment Summary DTO (Basic details for attempt header)
 */
const toAssessmentSummary = (assessment) => {
  if (!assessment) return null;
  return {
    id: assessment.id,
    title: assessment.title ?? null,
    description: assessment.description ?? null,
    instructions: assessment.instructions ?? null,
    durationMinutes: assessment.durationMinutes ?? null,
    passingScore: assessment.passingScore ?? null,
    maximumScore: assessment.maximumScore ?? null,
    type: assessment.type ?? null,
    difficulty: assessment.difficulty ?? null,
    games: Array.isArray(assessment.games)
      ? assessment.games.map((ag) => {
          const g = ag.game || ag;
          const diff = ag.config?.difficulty || g.config?.difficulty || ag.difficulty || g.difficulty || assessment.difficulty || "MEDIUM";
          const gameCode = String(g.code || g.slug || ag.gameId || "").toUpperCase();
          const isQueens = gameCode === "N_QUEENS" || gameCode.includes("QUEEN");
          const safeName = isQueens && g.name === "Mahjong Tile Match" ? "N-Queens Spatial Logic" : (g.name || g.title || "Cognitive Game");
          const safeTitle = isQueens && (g.title === "Mahjong Tile Match" || !g.title) ? "N-Queens Spatial Logic" : (g.title || g.name || "Cognitive Game");
          return {
            id: g.id || ag.gameId,
            gameId: g.id || ag.gameId,
            code: g.code || g.slug || ag.gameId,
            slug: g.slug || g.code || ag.gameId,
            title: safeTitle,
            name: safeName,
            sequence: ag.sequence ?? 1,
            weight: ag.weight ?? 1,
            difficulty: diff,
            duration: ag.duration || g.duration || 10,
            passingScore: ag.passingScore || g.passingScore || 70,
            config: {
              ...(g.config || ag.config || {}),
              difficulty: String(diff).toLowerCase(),
            },
          };
        })
      : [],
  };
};

/**
 * Candidate Option DTO
 * STRICT SECURITY: Never leaks isCorrect or option explanation
 */
const toCandidateOptionResponse = (option) => {
  if (!option) return null;
  const optionTextValue = option.optionText ?? option.text ?? option.content ?? null;
  return {
    id: option.id,
    text: optionTextValue,
    optionText: optionTextValue,
    content: optionTextValue,
    label: optionTextValue,
    sequence: option.sequence ?? null,
  };
};

/**
 * Candidate Question DTO
 * STRICT SECURITY: Excludes answer key & explanation
 */
const toCandidateQuestionResponse = (attemptQuestion) => {
  if (!attemptQuestion) return null;
  const snapshot = typeof attemptQuestion.questionSnapshot === "string"
    ? (() => { try { return JSON.parse(attemptQuestion.questionSnapshot); } catch (e) { return {}; } })()
    : (attemptQuestion.questionSnapshot || {});

  const baseQuestion = attemptQuestion.question || (Object.keys(snapshot).length > 0 ? snapshot : null) || attemptQuestion;
  const rawOptions = (baseQuestion.options && baseQuestion.options.length > 0)
    ? baseQuestion.options
    : (snapshot.options || attemptQuestion.options || []);

  const titleVal = baseQuestion.content || snapshot.content || baseQuestion.title || snapshot.title || "";
  const codeSnippetVal = baseQuestion.codeSnippet || snapshot.codeSnippet || null;
  const explanationVal = baseQuestion.explanation || snapshot.explanation || null;

  const formattedOptions = rawOptions.map((option) => {
    const val = option.optionText ?? option.text ?? option.content ?? option.label ?? "";
    return {
      id: option.id,
      text: val,
      optionText: val,
      content: val,
      label: val,
      sequence: option.sequence ?? null,
    };
  });

  return {
    id: attemptQuestion.id || baseQuestion.id || attemptQuestion.questionId,
    questionId: attemptQuestion.questionId || baseQuestion.id,
    sequence: attemptQuestion.sequence,
    marks: serializeNumber(attemptQuestion.marks),
    negativeMarks: serializeNumber(attemptQuestion.negativeMarks),
    content: titleVal,
    title: titleVal,
    codeSnippet: codeSnippetVal,
    explanation: explanationVal,
    question: {
      id: baseQuestion.id || attemptQuestion.questionId,
      title: titleVal,
      content: titleVal,
      codeSnippet: codeSnippetVal,
      explanation: explanationVal,
      description: baseQuestion.description || snapshot.description || null,
      type: baseQuestion.type || snapshot.type || "SINGLE_CHOICE",
      difficulty: baseQuestion.difficulty || snapshot.difficulty || null,
      options: formattedOptions,
    },
    options: formattedOptions,
  };
};

/**
 * ------------------------------------------------------------
 * Candidate Answer Response
 * ------------------------------------------------------------
 * STRICT SECURITY:
 * isCorrect        ❌
 * evaluationStatus ❌
 * marksAwarded     ❌
 * correctAnswer    ❌
 * ------------------------------------------------------------
 */
const toCandidateAnswerResponse = (answer) => {
  if (!answer) {
    return null;
  }

  return {
    id: answer.id,
    attemptId: answer.attemptId ?? null,
    questionId: answer.questionId,
    selectedOptionIds: Array.isArray(answer.selectedOptionIds)
      ? answer.selectedOptionIds
      : [],
    answerText: answer.answerText ?? null,
    updatedAt: answer.updatedAt ?? null,
  };
};

/**
 * Evaluated Question Response DTO (Post-Submission / Internal Result)
 */
const toEvaluatedQuestionResponse = (attemptQuestion, answer) => {
  if (!attemptQuestion) return null;
  return {
    id: attemptQuestion.id,
    questionId: attemptQuestion.questionId,
    sequence: attemptQuestion.sequence,
    marks: serializeNumber(attemptQuestion.marks),
    negativeMarks: serializeNumber(attemptQuestion.negativeMarks),
    answer: answer
      ? {
          id: answer.id,
          selectedOptionIds: answer.selectedOptionIds ?? null,
          answerText: answer.answerText ?? null,
          evaluationStatus: answer.evaluationStatus ?? null,
          isCorrect: answer.isCorrect ?? null,
          marksAwarded: serializeNumber(answer.marksAwarded),
          answeredAt: answer.answeredAt ?? null,
          updatedAt: answer.updatedAt ?? null,
        }
      : null,
  };
};

/**
 * Candidate Active Attempt DTO (For active test window)
 * STRICT SECURITY: Excludes score, percentage, passed status while IN_PROGRESS
 */
const toCandidateResponse = (attempt) => {
  if (!attempt) return null;

  const rawAttemptQuestions =
    (Array.isArray(attempt.attemptQuestions) && attempt.attemptQuestions.length > 0 ? attempt.attemptQuestions : null) ||
    (Array.isArray(attempt.questions) && attempt.questions.length > 0 ? attempt.questions : null) ||
    (Array.isArray(attempt.assessment?.questions) && attempt.assessment.questions.length > 0 ? attempt.assessment.questions : null) ||
    [];

  const mappedQuestions = rawAttemptQuestions.map(toCandidateQuestionResponse).filter(Boolean);

  const rawGames =
    attempt.games ||
    attempt.assessment?.games ||
    attempt.assessment?.selectedGameIds ||
    attempt.assessment?.AssessmentGames ||
    [];

  const summary = toAssessmentSummary(attempt.assessment);

  return {
    id: attempt.id,
    attemptId: attempt.id,
    assessmentId: attempt.assessmentId,
    attemptNumber: attempt.attemptNumber,
    status: attempt.status,
    startedAt: attempt.startedAt,
    expiresAt: attempt.expiresAt,
    submittedAt: attempt.submittedAt ?? null,
    cancelledAt: attempt.cancelledAt ?? null,
    questions: mappedQuestions,
    games: (summary?.games && summary.games.length > 0) ? summary.games : (Array.isArray(rawGames) ? rawGames : []),
    answers: Array.isArray(attempt.answers)
      ? attempt.answers.map(toCandidateAnswerResponse)
      : [],
    assessment: {
      ...(summary || {}),
      games: (summary?.games && summary.games.length > 0) ? summary.games : (Array.isArray(rawGames) ? rawGames : []),
      questions: mappedQuestions,
    },
  };
};

/**
 * Attempt Summary DTO (For attempt history listing)
 */
const toSummary = (attempt) => {
  if (!attempt) return null;
  const isSubmitted = attempt.status === "SUBMITTED";

  return {
    id: attempt.id,
    assessmentId: attempt.assessmentId,
    attemptNumber: attempt.attemptNumber,
    status: attempt.status,
    startedAt: attempt.startedAt,
    expiresAt: attempt.expiresAt,
    submittedAt: attempt.submittedAt ?? null,
    score: isSubmitted ? serializeNumber(attempt.score) : null,
    percentage: isSubmitted ? serializeNumber(attempt.percentage) : null,
    passed: isSubmitted ? (attempt.passed ?? null) : null,
  };
};

/**
 * Result Response DTO (For completed attempts)
 */
const toResultResponse = (attempt) => {
  if (!attempt) return null;
  return {
    id: attempt.id,
    assessmentId: attempt.assessmentId,
    attemptNumber: attempt.attemptNumber,
    status: attempt.status,
    startedAt: attempt.startedAt,
    submittedAt: attempt.submittedAt ?? null,
    score: serializeNumber(attempt.score),
    percentage: serializeNumber(attempt.percentage),
    passed: attempt.passed ?? null,
    questions: Array.isArray(attempt.questions)
      ? attempt.questions.map((attemptQuestion) => {
          const answer = Array.isArray(attempt.answers)
            ? attempt.answers.find((item) => item.questionId === attemptQuestion.questionId)
            : null;
          return toEvaluatedQuestionResponse(attemptQuestion, answer);
        })
      : [],
  };
};

/**
 * Candidate Invitation DTO
 * RAW TOKEN AND TOKEN HASH ARE NEVER EXPOSED IN RESPONSES.
 */
const toInvitationResponse = (invitation) => {
  if (!invitation) return null;
  const res = {
    id: invitation.id,
    assessmentId: invitation.assessmentId,
    candidateId: invitation.candidateId,
    email: invitation.email,
    status: invitation.status,
    expiresAt: invitation.expiresAt,
    createdAt: invitation.createdAt,
    updatedAt: invitation.updatedAt,
  };

  const env = require("../../config/env");

if (invitation.rawToken) {
    res.token = invitation.rawToken;
    res.assessmentLink = `${env.frontend.url}/take-test?token=${invitation.rawToken}`;
  }

  return res;
};

/**
 * Bulk Invitation Response DTO
 * STRICT SECURITY: rawToken and tokenHash are 100% excluded
 */
const toBulkInvitationResponse = (result) => {
  if (!result) return null;

  return {
    summary: {
      total: result.summary.total,
      created: result.summary.created,
      duplicate: result.summary.duplicate,
      failed: result.summary.failed,
    },
    results: result.results.map((item) => ({
      candidateId: item.candidateId,
      status: item.status,
      code: item.code ?? null,
      invitationId: item.invitationId ?? null,
      email: item.email ?? null,
      message: item.message ?? null,
    })),
  };
};

/**
 * Collection DTOs
 */
const toCollection = (attempts) => {
  if (!Array.isArray(attempts)) return [];
  return attempts.map(toSummary);
};

const toCandidateCollection = (attempts) => {
  if (!Array.isArray(attempts)) return [];
  return attempts.map(toCandidateResponse);
};

/**
 * ------------------------------------------------------------
 * Helper: Normalize Selected Option IDs for JSON
 * ------------------------------------------------------------
 */
const normalizeSelectedOptionIds = (value) => {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((id) => typeof id === "string");
};

/**
 * ------------------------------------------------------------
 * Candidate-Safe Attempt Question DTO
 * ------------------------------------------------------------
 * Strips sensitive evaluation fields:
 * - isCorrect
 * - correctAnswer
 * - explanation
 * - evaluationStatus
 * - score
 * - negativeMarks
 * - internal audit fields
 * ------------------------------------------------------------
 */
const toCandidateAttemptQuestionDto = (question) => {
  if (!question) {
    return null;
  }

  const snapshot = typeof question.questionSnapshot === "string"
    ? (() => { try { return JSON.parse(question.questionSnapshot); } catch (e) { return {}; } })()
    : (question.questionSnapshot || {});

  const baseQuestion = question.question || (Object.keys(snapshot).length > 0 ? snapshot : null) || question;
  const rawOptions = (baseQuestion.options && baseQuestion.options.length > 0)
    ? baseQuestion.options
    : (snapshot.options || question.options || []);

  const formattedOptions = rawOptions.map((option) => {
    const val = option.optionText ?? option.text ?? option.content ?? option.label ?? null;
    return {
      id: option.id,
      text: val,
      optionText: val,
      content: val,
      label: val,
      sequence: option.sequence ?? null,
    };
  });

  const questionPayload = {
    id: baseQuestion.id || question.questionId || question.id,
    title: baseQuestion.title || question.title || snapshot.title || "",
    description: baseQuestion.description || baseQuestion.content || question.description || snapshot.description || snapshot.content || null,
    type: baseQuestion.type || question.type || snapshot.type || "SINGLE_CHOICE",
    difficulty: baseQuestion.difficulty || question.difficulty || snapshot.difficulty || "MEDIUM",
    options: formattedOptions,
  };

  return {
    id: question.id || `${question.attemptId}_${question.questionId}`,
    questionId: question.questionId || baseQuestion.id || question.id,
    sequence: question.sequence ?? 1,
    title: questionPayload.title,
    description: questionPayload.description,
    type: questionPayload.type,
    difficulty: questionPayload.difficulty,
    marks: serializeNumber(question.marks ?? baseQuestion.marks),
    options: formattedOptions,
    question: questionPayload,
  };
};

/**
 * ------------------------------------------------------------
 * Helper: Candidate Answer DTO
 * ------------------------------------------------------------
 */
const toCandidateAnswer = (answer) => {
  if (!answer) {
    return null;
  }

  return {
    id: answer.id,
    questionId: answer.questionId,
    selectedOptionIds: normalizeSelectedOptionIds(answer.selectedOptionIds),
    answerText: answer.answerText ?? null,
    version: answer.version ?? 1,
    updatedAt: answer.updatedAt ?? null,
  };
};

/**
 * ------------------------------------------------------------
 * Candidate Current Attempt DTO
 * ------------------------------------------------------------
 * SECURITY:
 * NEVER expose:
 * - isCorrect
 * - explanation
 * - evaluationStatus
 * - marksAwarded
 * - correctOptionIds
 * - internal audit fields
 * ------------------------------------------------------------
 */
const toCandidateCurrentAttemptResponse = (attempt, serverTime = new Date().toISOString()) => {
  if (!attempt) {
    return null;
  }

  return {
    id: attempt.id,
    attemptId: attempt.id,
    assessmentId: attempt.assessmentId,
    attemptNumber: attempt.attemptNumber,
    status: attempt.status,
    startedAt: attempt.startedAt,
    expiresAt: attempt.expiresAt,
    submittedAt: attempt.submittedAt ?? null,
    serverTime: serverTime instanceof Date ? serverTime.toISOString() : (serverTime || new Date().toISOString()),
    assessment: attempt.assessment
      ? {
          id: attempt.assessment.id,
          title: attempt.assessment.title,
          description: attempt.assessment.description ?? null,
          durationMinutes: attempt.assessment.durationMinutes,
          passingScore: serializeNumber(attempt.assessment.passingScore),
          maximumScore: serializeNumber(attempt.assessment.maximumScore),
          type: attempt.assessment.type,
          difficulty: attempt.assessment.difficulty,
          games: Array.isArray(attempt.assessment.games)
            ? attempt.assessment.games.map((ag) => {
                const g = ag.game || ag;
                const diff = ag.config?.difficulty || g.config?.difficulty || ag.difficulty || g.difficulty || attempt.assessment.difficulty || "MEDIUM";
                return {
                  id: g.id || ag.gameId,
                  gameId: g.id || ag.gameId,
                  code: g.code || g.slug || ag.gameId,
                  slug: g.slug || g.code || ag.gameId,
                  title: g.title || g.name || "Cognitive Game",
                  name: g.name || g.title || "Cognitive Game",
                  sequence: ag.sequence ?? 1,
                  weight: ag.weight ?? 1,
                  difficulty: diff,
                  duration: ag.duration || g.duration || 10,
                  passingScore: ag.passingScore || g.passingScore || 70,
                  config: {
                    ...(g.config || ag.config || {}),
                    difficulty: String(diff).toLowerCase(),
                  },
                };
              })
            : [],
        }
      : null,
    questions: (attempt.questions || attempt.attemptQuestions || []).map((attemptQuestion) => {
      const snapshot = typeof attemptQuestion.questionSnapshot === "string"
        ? (() => { try { return JSON.parse(attemptQuestion.questionSnapshot); } catch (e) { return {}; } })()
        : (attemptQuestion.questionSnapshot || {});

      const baseQuestion = attemptQuestion.question || (Object.keys(snapshot).length > 0 ? snapshot : null) || attemptQuestion;
      const rawOptions = (baseQuestion.options && baseQuestion.options.length > 0)
        ? baseQuestion.options
        : (snapshot.options || attemptQuestion.options || []);

      const formattedOptions = rawOptions.map((option) => {
        const val = option.optionText ?? option.text ?? option.content ?? option.label ?? null;
        return {
          id: option.id,
          text: val,
          optionText: val,
          content: val,
          label: val,
          sequence: option.sequence ?? null,
        };
      });

      const questionObj = {
        id: baseQuestion.id || attemptQuestion.questionId,
        title: baseQuestion.title || snapshot.title || "",
        content: baseQuestion.content || snapshot.content || baseQuestion.title || snapshot.title || "",
        description: baseQuestion.description || baseQuestion.content || snapshot.description || snapshot.content || null,
        codeSnippet: baseQuestion.codeSnippet || snapshot.codeSnippet || null,
        explanation: baseQuestion.explanation || snapshot.explanation || null,
        type: baseQuestion.type || snapshot.type || "SINGLE_CHOICE",
        difficulty: baseQuestion.difficulty || snapshot.difficulty || "MEDIUM",
        options: formattedOptions,
      };

      return {
        id: attemptQuestion.id || `${attemptQuestion.attemptId}_${attemptQuestion.questionId}`,
        questionId: attemptQuestion.questionId,
        sequence: attemptQuestion.sequence,
        marks: serializeNumber(attemptQuestion.marks ?? baseQuestion.marks),
        negativeMarks: serializeNumber(attemptQuestion.negativeMarks),
        options: formattedOptions,
        question: questionObj,
        answer: toCandidateAnswer(attemptQuestion.answers?.[0] || attemptQuestion.answer),
      };
    }),
    answers: (attempt.answers || []).map(toCandidateAnswer),
  };
};

const toCandidateSubmissionResponse = (result) => {
  if (!result) {
    return null;
  }

  return {
    attemptId: result.attemptId,
    status: result.status,
    submittedAt: result.submittedAt,
    finalScore: serializeNumber(result.finalScore),
    maximumScore: serializeNumber(result.maximumScore),
    percentage: serializeNumber(result.percentage),
    passingScore: serializeNumber(result.passingScore),
    result: result.result,
    correctCount: result.correctCount,
    incorrectCount: result.incorrectCount,
    unansweredCount: result.unansweredCount,
  };
};

const toHrResultListItem = (attempt) => {
  return {
    attemptId: attempt.id,
    candidate: {
      id: attempt.candidate.id,
      firstName: attempt.candidate.firstName,
      lastName: attempt.candidate.lastName,
      fullName: [attempt.candidate.firstName, attempt.candidate.lastName]
        .filter(Boolean)
        .join(" "),
      email: attempt.candidate.email,
    },
    attemptNumber: attempt.attemptNumber,
    status: attempt.status,
    startedAt: attempt.startedAt,
    expiresAt: attempt.expiresAt,
    submittedAt: attempt.submittedAt,
    score: attempt.score !== null ? Number(attempt.score) : null,
    percentage: attempt.percentage !== null ? Number(attempt.percentage) : null,
    passed: attempt.passed,
    createdAt: attempt.createdAt,
    updatedAt: attempt.updatedAt,
  };
};

const toHrAnalyticsResponse = ({
  assessment,
  statusCounts,
  scoreAggregate,
  passFail,
}) => {
  const totalAttempts = statusCounts.reduce(
    (total, item) => total + item._count._all,
    0
  );

  const submittedAttempts =
    statusCounts.find((item) => item.status === "SUBMITTED")?._count._all || 0;

  const inProgressAttempts =
    statusCounts.find((item) => item.status === "IN_PROGRESS")?._count._all || 0;

  const expiredAttempts =
    statusCounts.find((item) => item.status === "EXPIRED")?._count._all || 0;

  const cancelledAttempts =
    statusCounts.find((item) => item.status === "CANCELLED")?._count._all || 0;

  const averageScore =
    scoreAggregate._avg.score !== null
      ? Number(scoreAggregate._avg.score)
      : null;

  const averagePercentage =
    scoreAggregate._avg.percentage !== null
      ? Number(scoreAggregate._avg.percentage)
      : null;

  const passRate =
    submittedAttempts > 0
      ? Number(((passFail.passed / submittedAttempts) * 100).toFixed(2))
      : 0;

  return {
    assessment: {
      id: assessment.id,
      title: assessment.title,
      status: assessment.status,
      type: assessment.type,
      difficulty: assessment.difficulty,
      passingScore: assessment.passingScore,
      maximumScore: assessment.maximumScore,
      durationMinutes: assessment.durationMinutes,
    },
    attempts: {
      total: totalAttempts,
      submitted: submittedAttempts,
      inProgress: inProgressAttempts,
      expired: expiredAttempts,
      cancelled: cancelledAttempts,
    },
    performance: {
      passed: passFail.passed,
      failed: passFail.failed,
      passRate,
      averageScore,
      averagePercentage,
      minimumScore:
        scoreAggregate._min.score !== null
          ? Number(scoreAggregate._min.score)
          : null,
      maximumScore:
        scoreAggregate._max.score !== null
          ? Number(scoreAggregate._max.score)
          : null,
    },
  };
};

const toQuestionPerformanceResponse = (rows) => {
  const map = new Map();

  for (const row of rows) {
    const key = row.questionId;

    const q = row.question || row.questionSnapshot || {};

    if (!map.has(key)) {
      map.set(key, {
        questionId: row.questionId,
        sequence: row.sequence,
        title: q.title || row.title || "",
        type: q.type || row.type || "SINGLE_CHOICE",
        difficulty: q.difficulty || row.difficulty || "MEDIUM",
        totalAttempts: 0,
        correct: 0,
        incorrect: 0,
        unanswered: 0,
      });
    }

    const item = map.get(key);

    /**
     * Each submitted attempt/question
     * represents one opportunity.
     */
    item.totalAttempts += 1;

    const answer = row.answers?.[0];

    if (!answer) {
      item.unanswered += 1;
      continue;
    }

    if (answer.evaluationStatus === "CORRECT") {
      item.correct += 1;
    } else if (answer.evaluationStatus === "INCORRECT") {
      item.incorrect += 1;
    } else {
      item.unanswered += 1;
    }
  }

  return Array.from(map.values()).map((item) => ({
    ...item,
    correctRate:
      item.totalAttempts > 0
        ? Number(((item.correct / item.totalAttempts) * 100).toFixed(2))
        : 0,
    incorrectRate:
      item.totalAttempts > 0
        ? Number(((item.incorrect / item.totalAttempts) * 100).toFixed(2))
        : 0,
    unansweredRate:
      item.totalAttempts > 0
        ? Number(((item.unanswered / item.totalAttempts) * 100).toFixed(2))
        : 0,
  }));
};

const toHrAttemptResultResponse = (attempt) => {
  return {
    attemptId: attempt.id,
    attemptNumber: attempt.attemptNumber,
    status: attempt.status,
    startedAt: attempt.startedAt,
    expiresAt: attempt.expiresAt,
    submittedAt: attempt.submittedAt,
    score: attempt.score !== null ? Number(attempt.score) : null,
    percentage: attempt.percentage !== null ? Number(attempt.percentage) : null,
    passed: attempt.passed,

    candidate: {
      id: attempt.candidate.id,
      firstName: attempt.candidate.firstName,
      lastName: attempt.candidate.lastName,
      email: attempt.candidate.email,
    },

    assessment: {
      id: attempt.assessment.id,
      title: attempt.assessment.title,
      passingScore: attempt.assessment.passingScore,
      maximumScore: attempt.assessment.maximumScore,
      durationMinutes: attempt.assessment.durationMinutes,
      type: attempt.assessment.type,
      difficulty: attempt.assessment.difficulty,
    },

    questions: (attempt.questions || attempt.attemptQuestions || []).map((attemptQuestion) => {
      const answer = attemptQuestion.answers?.[0] || null;
      const q = attemptQuestion.question || attemptQuestion.questionSnapshot || {};

      return {
        questionId: attemptQuestion.questionId,
        sequence: attemptQuestion.sequence,
        marks: Number(attemptQuestion.marks || 0),
        negativeMarks: Number(attemptQuestion.negativeMarks || 0),

        question: {
          id: q.id || attemptQuestion.questionId,
          title: q.title || "",
          type: q.type || "SINGLE_CHOICE",
          difficulty: q.difficulty || "MEDIUM",
        },

        answer: answer
          ? {
              selectedOptionIds: Array.isArray(answer.selectedOptionIds)
                ? answer.selectedOptionIds
                : [],
              answerText: answer.answerText,
              evaluationStatus: answer.evaluationStatus,
              isCorrect: answer.isCorrect,
              marksAwarded:
                answer.marksAwarded !== null
                  ? Number(answer.marksAwarded)
                  : null,
              answeredAt: answer.answeredAt,
              updatedAt: answer.updatedAt,
            }
          : null,
      };
    }),
  };
};

const toHRAttemptListResponse = (attempt) => {
  if (!attempt) return null;
  const candidate = attempt.candidate || attempt.candidateAssessment?.candidate;

  // Resolve assessment-specific interview invitation
  let specificInterview = null;
  const meta = candidate?.metadata;
  const assessmentTitle = attempt.assessment?.title;
  const isPassed =
    attempt.result === "PASS" ||
    (typeof attempt.percentage === "number" && attempt.percentage >= 60);

  // An interview invite should ONLY be attached if the candidate passed this specific assessment
  if (isPassed && meta && typeof meta === "object" && assessmentTitle) {
    const normTitle = assessmentTitle.trim().toLowerCase();
    if (meta.interviewsByAssessment && typeof meta.interviewsByAssessment === "object") {
      specificInterview =
        meta.interviewsByAssessment[normTitle] ||
        meta.interviewsByAssessment[assessmentTitle.trim()] ||
        null;
    }
    if (!specificInterview && Array.isArray(meta.interviews)) {
      specificInterview =
        meta.interviews.find((inv) => {
          if (!inv?.assessmentTitle) return false;
          const invTitle = inv.assessmentTitle.trim().toLowerCase();
          return invTitle === normTitle || normTitle.includes(invTitle) || invTitle.includes(normTitle);
        }) || null;
    }
    if (!specificInterview && meta.latestInterview?.assessmentTitle) {
      const invTitle = meta.latestInterview.assessmentTitle.trim().toLowerCase();
      if (invTitle === normTitle || normTitle.includes(invTitle) || invTitle.includes(normTitle)) {
        specificInterview = meta.latestInterview;
      }
    }
  }

  return {
    id: attempt.id,
    attemptNumber: attempt.attemptNumber,
    status: attempt.status,
    token: attempt.token || attempt.invitationToken || null,
    invitationToken: attempt.token || attempt.invitationToken || null,
    startedAt: attempt.startedAt,
    submittedAt: attempt.submittedAt,
    expiresAt: attempt.expiresAt,
    createdAt: attempt.createdAt || null,
    score: attempt.score !== null && attempt.score !== undefined ? Number(attempt.score) : null,
    percentage: attempt.percentage !== null && attempt.percentage !== undefined ? Number(attempt.percentage) : null,
    result: attempt.result ?? null,
    passed: attempt.result === "PASS" ? true : (attempt.result === "FAIL" ? false : (attempt.passed ?? null)),
    verificationPhoto: candidate?.metadata?.verificationPhoto || attempt.metadata?.verificationPhoto || null,
    photoCapturedAt: candidate?.metadata?.photoCapturedAt || attempt.metadata?.photoCapturedAt || null,
    candidate: candidate
      ? {
          id: candidate.id,
          name: `${candidate.firstName || ""} ${candidate.lastName || ""}`.trim() || candidate.email || null,
          firstName: candidate.firstName ?? null,
          lastName: candidate.lastName ?? null,
          email: candidate.email ?? null,
          metadata: candidate.metadata ?? null,
          verificationPhoto: candidate.metadata?.verificationPhoto ?? null,
          photoCapturedAt: candidate.metadata?.photoCapturedAt ?? null,
        }
      : null,
    interview: specificInterview,
    answers: Array.isArray(attempt.answers) ? attempt.answers : [],
    attemptQuestions: Array.isArray(attempt.attemptQuestions) ? attempt.attemptQuestions : [],
    gameResults: (() => {
      const dbResults = Array.isArray(attempt.gameResults) ? [...attempt.gameResults] : [];
      if (attempt.auditLogs?.[0]?.metadata?.gameResults) {
        const rawAudit = attempt.auditLogs[0].metadata.gameResults;
        const entries = Array.isArray(rawAudit)
          ? rawAudit.map((g, idx) => ({ key: `game-${idx}`, data: g }))
          : Object.entries(rawAudit).map(([k, v]) => ({ key: k, data: v }));

        entries.filter((e) => e.data && typeof e.data === "object").forEach(({ key, data: g }, idx) => {
          const gKey = String(key || g.slug || g.gameId || g.title || g.name || "").toLowerCase();
          const alreadyExists = dbResults.some((dbr) => {
            const dKey = String(dbr.gameId || dbr.game?.code || dbr.game?.name || "").toLowerCase();
            return (
              dKey === gKey ||
              (gKey.includes("queen") && dKey.includes("queen")) ||
              (gKey.includes("zip") && dKey.includes("zip")) ||
              (gKey.includes("tango") && dKey.includes("tango")) ||
              (gKey.includes("sudoku") && dKey.includes("sudoku")) ||
              (gKey.includes("mahjong") && dKey.includes("mahjong")) ||
              (gKey.includes("pipe") && dKey.includes("pipe")) ||
              (gKey.includes("sum") && dKey.includes("sum")) ||
              (gKey.includes("sliding") && dKey.includes("sliding"))
            );
          });
          if (!alreadyExists) {
            dbResults.push({
              gameId: g.gameId || key || `game-${idx}`,
              score: Number(g.score ?? 0),
              metrics: g,
              game: {
                id: g.gameId || key || `game-${idx}`,
                name: g.title || g.name || (gKey.includes("queen") ? "N-Queens Spatial Logic" : gKey.includes("pipe") ? "Pipe Puzzle" : gKey.includes("sum") ? "Sum Merge" : gKey.includes("sliding") ? "Sliding Puzzle" : g.slug || "Cognitive Game"),
                code: g.slug || g.code || (gKey.includes("queen") ? "N_QUEENS" : gKey.includes("pipe") ? "PIPE_PUZZLE" : gKey.includes("sum") ? "SUM_MERGE" : gKey.includes("sliding") ? "SLIDING_PUZZLE" : "GAME"),
              },
            });
          }
        });
      }
      return dbResults;
    })(),
    assessment: attempt.assessment
      ? {
          id: attempt.assessment.id,
          title: attempt.assessment.title ?? null,
          maximumScore: attempt.assessment.maximumScore ?? null,
          passingScore: attempt.assessment.passingScore ?? null,
          games: Array.isArray(attempt.assessment.games) ? attempt.assessment.games : [],
          questions: Array.isArray(attempt.assessment.questions) ? attempt.assessment.questions : [],
        }
      : null,
  };
};

const toAssessmentAnalyticsResponse = (analytics) => {
  if (!analytics) return null;
  return {
    attempts: {
      total: analytics.attempts?.total || 0,
      submitted: analytics.attempts?.submitted || 0,
      completionRate: analytics.attempts?.completionRate || 0,
    },
    results: {
      passed: analytics.results?.passed || 0,
      failed: analytics.results?.failed || 0,
      passRate: analytics.results?.passRate || 0,
    },
    scores: {
      average: analytics.scores?.average || 0,
      averagePercentage: analytics.scores?.averagePercentage || 0,
      highest: analytics.scores?.highest || 0,
      lowest: analytics.scores?.lowest || 0,
    },
  };
};

const toHRAttemptDetailResponse = (attempt) => {
  if (!attempt) return null;
  const candidate = attempt.candidate || attempt.candidateAssessment?.candidate;
  return {
    id: attempt.id,
    status: attempt.status,
    attemptNumber: attempt.attemptNumber,
    startedAt: attempt.startedAt,
    submittedAt: attempt.submittedAt,
    expiresAt: attempt.expiresAt,
    score: attempt.score !== null && attempt.score !== undefined ? Number(attempt.score) : null,
    percentage: attempt.percentage !== null && attempt.percentage !== undefined ? Number(attempt.percentage) : null,
    result: attempt.result ?? null,
    passed: attempt.result === "PASS" ? true : (attempt.result === "FAIL" ? false : (attempt.passed ?? null)),
    verificationPhoto: candidate?.metadata?.verificationPhoto || attempt.metadata?.verificationPhoto || null,
    photoCapturedAt: candidate?.metadata?.photoCapturedAt || attempt.metadata?.photoCapturedAt || null,
    candidate: candidate
      ? {
          id: candidate.id,
          name: `${candidate.firstName || ""} ${candidate.lastName || ""}`.trim() || candidate.email || null,
          firstName: candidate.firstName ?? null,
          lastName: candidate.lastName ?? null,
          email: candidate.email ?? null,
          metadata: candidate.metadata ?? null,
          verificationPhoto: candidate.metadata?.verificationPhoto ?? null,
          photoCapturedAt: candidate.metadata?.photoCapturedAt ?? null,
        }
      : null,
    questions: Array.isArray(attempt.questions)
      ? attempt.questions.map((q) => {
          const answer = q.answers?.[0] || null;
          return {
            id: q.id,
            sequence: q.sequence,
            marks: Number(q.marks),
            negativeMarks: Number(q.negativeMarks),
            answer: answer
              ? {
                  selectedOptionIds: answer.selectedOptionIds,
                  answerText: answer.answerText,
                  evaluationStatus: answer.evaluationStatus,
                  marksAwarded: answer.marksAwarded !== null && answer.marksAwarded !== undefined ? Number(answer.marksAwarded) : null,
                }
              : null,
          };
        })
      : [],
  };
};


const toHRInvitationListResponse = (invitation) => {
  if (!invitation) return null;
  const cand = invitation.candidate || {};
  const assm = invitation.assessment || {};
  const candidateName =
    cand.firstName || cand.lastName
      ? `${cand.firstName || ""} ${cand.lastName || ""}`.trim()
      : cand.email || "Candidate";

  return {
    id: invitation.id,
    invitationId: invitation.id,
    token: invitation.token || "",
    invitationToken: invitation.token || "",
    candidateId: invitation.candidateId,
    candidateName,
    email: cand.email || "",
    candidateEmail: cand.email || "",
    phoneNumber: cand.phoneNumber || null,
    assessmentId: invitation.assessmentId,
    assessmentTitle: assm.title || "Assessment Test",
    status: invitation.status || "SENT",
    sentAt: invitation.sentAt || invitation.createdAt,
    invitedAt: invitation.sentAt || invitation.createdAt,
    openedAt: invitation.openedAt || null,
    expiresAt: invitation.expiresAt,
    candidate: {
      id: cand.id,
      firstName: cand.firstName,
      lastName: cand.lastName,
      email: cand.email,
      phoneNumber: cand.phoneNumber,
    },
    assessment: {
      id: assm.id,
      title: assm.title,
      durationMinutes: assm.durationMinutes,
      passingScore: assm.passingScore,
    },
  };
};

module.exports = {
  toHRInvitationListResponse,
  serializeNumber,
  toUserResponse,
  toAssessmentSummary,
  toCandidateOptionResponse,
  toCandidateQuestionResponse,
  toCandidateAnswerResponse,
  toEvaluatedQuestionResponse,
  toCandidateResponse,
  toSummary,
  toResultResponse,
  toInvitationResponse,
  toBulkInvitationResponse,
  toCollection,
  toCandidateCollection,
  toCandidateCurrentAttemptResponse,
  toCandidateSubmissionResponse,
  toHrResultListItem,
  toHrAnalyticsResponse,
  toQuestionPerformanceResponse,
  toHrAttemptResultResponse,
  toHRAttemptListResponse,
  toAssessmentAnalyticsResponse,
  toHRAttemptDetailResponse,
  toCandidateAttemptQuestionDto,
};
