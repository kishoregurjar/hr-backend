const { prisma } = require("../../config/prisma");
const { getCanonicalGameCode } = require("../game/game.constants");

/**
 * ==========================================================
 * Assessment Prisma Select Projections
 * ==========================================================
 */
const ASSESSMENT_LIST_SELECT = Object.freeze({
  id: true,
  companyId: true,
  isQuarantined: true,
  title: true,
  description: true,
  durationMinutes: true,
  passingScore: true,
  maximumScore: true,
  type: true,
  status: true,
  startsAt: true,
  endsAt: true,
  createdById: true,
  createdAt: true,
  updatedAt: true,
  questions: {
    select: {
      questionId: true,
      points: true,
    },
  },
  games: {
    select: {
      gameId: true,
      weight: true,
      game: {
        select: {
          id: true,
          code: true,
          name: true,
        },
      },
    },
  },
});

const ASSESSMENT_DETAIL_SELECT = Object.freeze({
  id: true,
  companyId: true,
  isQuarantined: true,
  title: true,
  description: true,
  durationMinutes: true,
  passingScore: true,
  maximumScore: true,
  type: true,
  status: true,
  startsAt: true,
  endsAt: true,
  createdById: true,
  createdAt: true,
  updatedAt: true,
  createdBy: {
    select: {
      id: true,
      name: true,
      email: true,
    },
  },
  questions: {
    orderBy: {
      orderIndex: "asc",
    },
    select: {
      assessmentId: true,
      questionId: true,
      orderIndex: true,
      points: true,
      negativePoints: true,
      question: {
        select: {
          id: true,
          title: true,
          content: true,
          type: true,
          difficulty: true,
          status: true,
          explanation: true,
          codeSnippet: true,
          options: {
            select: {
              id: true,
              optionText: true,
              isCorrect: true,
              sequence: true,
            },
            orderBy: {
              sequence: "asc",
            },
          },
        },
      },
    },
  },
  games: {
    orderBy: {
      sequence: "asc",
    },
    select: {
      assessmentId: true,
      gameId: true,
      sequence: true,
      weight: true,
      config: true,
      game: {
        select: {
          id: true,
          code: true,
          name: true,
          description: true,
          isActive: true,
        },
      },
    },
  },
});

/**
 * Helper to resolve database client (standalone Prisma OR active transaction client tx)
 */
const getClient = (tx) =>
  tx && typeof tx === "object" && tx.assessment ? tx : prisma;

/**
 * ==========================================================
 * Assessment Repository
 * ==========================================================
 * Pure Data Access Layer for Assessment model.
 * Placed directly at module root matching Option A Standard.
 * ==========================================================
 */
class AssessmentRepository {
  /**
   * Find Assessment By ID
   */
  async findById(id, options = {}, tx) {
    const db = getClient(tx);
    const { detailed = true } = options;

    return db.assessment.findUnique({
      where: { id },
      select: detailed ? ASSESSMENT_DETAIL_SELECT : ASSESSMENT_LIST_SELECT,
    });
  }

  /**
   * Find Assessment By ID Using Transaction Client
   */
  async findByIdTx(tx, id, options = {}) {
    return this.findById(id, options, tx);
  }

  /**
   * Find Assessment By Title (Case-insensitive exact match)
   */
  async findByTitle(title, options = {}, tx) {
    const db = getClient(tx);
    const { excludeId = undefined, companyId = undefined } = options;

    const where = {
      title: {
        equals: title.trim(),
        mode: "insensitive",
      },
    };

    if (excludeId) {
      where.id = {
        not: excludeId,
      };
    }

    if (companyId) {
      where.OR = [
        { companyId },
        {
          companyId: null,
          createdBy: {
            companyMembers: {
              some: {
                companyId,
              },
            },
          },
        },
      ];
    }

    return db.assessment.findFirst({
      where,
      select: ASSESSMENT_LIST_SELECT,
    });
  }

  /**
   * Create Assessment
   */
  async create(tx, data) {
    const db = getClient(tx);
    const {
      instructions: _inst,
      maxAttempts: _mA,
      difficulty: _diff,
      publishAt: _pA,
      ...cleanData
    } = data || {};

    return db.assessment.create({
      data: cleanData,
      select: ASSESSMENT_DETAIL_SELECT,
    });
  }

  /**
   * Update Assessment
   */
  async update(tx, id, data) {
    const db = getClient(tx);
    const {
      instructions: _inst,
      maxAttempts: _mA,
      difficulty: _diff,
      publishAt: _pA,
      ...cleanData
    } = data || {};

    return db.assessment.update({
      where: { id },
      data: cleanData,
      select: ASSESSMENT_DETAIL_SELECT,
    });
  }

  /**
   * Archive Assessment (Safe soft-delete replacement preserving audit history)
   */
  async archive(tx, id) {
    const db = getClient(tx);
    return db.assessment.update({
      where: { id },
      data: { status: "ARCHIVED" },
      select: ASSESSMENT_LIST_SELECT,
    });
  }

  /**
   * Soft Delete Assessment (Alias for archive)
   */
  async softDelete(tx, id) {
    return this.archive(tx, id);
  }

  /**
   * Restore Assessment (Reverts status to DRAFT)
   */
  async restore(tx, id) {
    const db = getClient(tx);
    return db.assessment.update({
      where: { id },
      data: { status: "DRAFT" },
      select: ASSESSMENT_DETAIL_SELECT,
    });
  }

  /**
   * Atomic State Transition for Assessment
   */
  async transitionStatus(tx, { id, fromStatus, toStatus, data = {} }) {
    const db = getClient(tx);
    try {
      const existing = await db.assessment.findFirst({
        where: { id },
      });

      if (!existing) {
        return null;
      }

      if (existing.status === toStatus) {
        return this.findById(id, { detailed: true }, tx);
      }

      if (fromStatus && existing.status !== fromStatus) {
        return null;
      }

      return await db.assessment.update({
        where: { id },
        data: {
          ...data,
          status: toStatus,
        },
        select: ASSESSMENT_DETAIL_SELECT,
      });
    } catch (_err) {
      console.error("assessmentRepository.transitionStatus error:", _err);
      return null;
    }
  }

  /**
   * Publish Assessment
   */
  async publish(tx, id) {
    const db = getClient(tx);
    return db.assessment.update({
      where: { id },
      data: {
        status: "PUBLISHED",
      },
      select: ASSESSMENT_DETAIL_SELECT,
    });
  }

  /**
   * Unpublish Assessment
   */
  async unpublish(tx, id) {
    const db = getClient(tx);
    return db.assessment.update({
      where: { id },
      data: {
        status: "DRAFT",
      },
      select: ASSESSMENT_DETAIL_SELECT,
    });
  }

  /**
   * Activate Assessment
   */
  async activate(tx, id) {
    const db = getClient(tx);
    return db.assessment.update({
      where: { id },
      data: {
        status: "ACTIVE",
      },
      select: ASSESSMENT_DETAIL_SELECT,
    });
  }

  /**
   * Archive Assessment
   */
  async archive(tx, id) {
    const db = getClient(tx);
    return db.assessment.update({
      where: { id },
      data: {
        status: "ARCHIVED",
      },
      select: ASSESSMENT_DETAIL_SELECT,
    });
  }

  /**
   * List Paginated Assessments
   */
  async listPaginated(options = {}, tx) {
    const db = getClient(tx);

    const page = Math.max(1, parseInt(options.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(options.limit, 10) || 10));
    const skip = (page - 1) * limit;

    const where = {};

    if (options.status && options.status !== "all") {
      where.status = options.status;
    } else if (options.status !== "all") {
      where.status = { not: "ARCHIVED" };
    }

    if (options.type && options.type !== "all") {
      where.type = options.type;
    }

    const andConditions = [];

    if (!options.includeQuarantined) {
      andConditions.push({ isQuarantined: false });
    }

    if (options.companyId) {
      andConditions.push({
        OR: [
          { companyId: options.companyId },
          {
            companyId: null,
            createdBy: {
              companyMembers: {
                some: { companyId: options.companyId },
              },
            },
          },
        ],
      });
    } else if (options.createdById) {
      andConditions.push({ createdById: options.createdById });
    }

    if (options.search && options.search.trim()) {
      const search = options.search.trim();
      andConditions.push({
        OR: [
          { title: { contains: search, mode: "insensitive" } },
          { description: { contains: search, mode: "insensitive" } },
        ],
      });
    }

    if (andConditions.length > 0) {
      where.AND = andConditions;
    }

    const sortBy = options.sortBy || "createdAt";
    const sortOrder = options.sortOrder === "asc" ? "asc" : "desc";

    const [items, total] = await Promise.all([
      db.assessment.findMany({
        where,
        skip,
        take: limit,
        orderBy: {
          [sortBy]: sortOrder,
        },
        select: ASSESSMENT_LIST_SELECT,
      }),
      db.assessment.count({ where }),
    ]);

    const totalPages = Math.ceil(total / limit) || 1;

    return {
      items,
      total,
      page,
      limit,
      totalPages,
    };
  }

  /**
   * Add / Assign Multiple Questions to Assessment
   */
  async addQuestions(tx, assessmentId, questionsData = []) {
    const db = getClient(tx);
    if (!Array.isArray(questionsData) || questionsData.length === 0) {
      return [];
    }

    const records = questionsData
      .map((item, idx) => ({
        assessmentId,
        questionId: typeof item === "object" ? item.questionId || item.id : item,
        orderIndex: item.sequence !== undefined ? item.sequence : (item.orderIndex || idx),
        points: item.marks !== undefined ? item.marks : (item.points || 1),
        negativePoints: item.negativeMarks !== undefined ? item.negativeMarks : (item.negativePoints || 0.0),
      }))
      .filter((item) => Boolean(item.questionId));

    if (records.length === 0) return [];

    await db.assessmentQuestion.createMany({
      data: records,
      skipDuplicates: true,
    });

    return db.assessmentQuestion.findMany({
      where: { assessmentId },
    });
  }

  /**
   * Assign Question to Assessment
   */
  async assignQuestion(tx, assessmentId, questionId, orderIndex = 0, points = 1, negativePoints = 0.0) {
    const db = getClient(tx);
    return db.assessmentQuestion.upsert({
      where: {
        assessmentId_questionId: {
          assessmentId,
          questionId,
        },
      },
      create: {
        assessmentId,
        questionId,
        orderIndex,
        points,
        negativePoints,
      },
      update: {
        orderIndex,
        points,
        negativePoints,
      },
    });
  }

  /**
   * Remove Question from Assessment
   */
  async removeQuestion(tx, assessmentId, questionId) {
    const db = getClient(tx);
    return db.assessmentQuestion.delete({
      where: {
        assessmentId_questionId: {
          assessmentId,
          questionId,
        },
      },
    });
  }

  /**
   * Clear All Questions from Assessment
   */
  async clearQuestions(tx, assessmentId) {
    const db = getClient(tx);
    return db.assessmentQuestion.deleteMany({
      where: {
        assessmentId,
      },
    });
  }

  /**
   * Synchronize Games Attached to Assessment
   */
  async syncGames(tx, assessmentId, gameIds = []) {
    const db = getClient(tx);
    await db.assessmentGame.deleteMany({
      where: {
        assessmentId,
      },
    });

    if (!Array.isArray(gameIds) || gameIds.length === 0) {
      return [];
    }

    const cleanGameIds = gameIds.filter(Boolean);

    if (cleanGameIds.length === 0) return [];

    const allDbGames = await db.game.findMany({
      where: { deletedAt: null },
    });

    const gameMap = new Map();
    allDbGames.forEach((g) => {
      // In-place healing for existing N_QUEENS record with legacy fallback name
      if (g.code === "N_QUEENS" && g.name !== "N-Queens Spatial Logic") {
        g.name = "N-Queens Spatial Logic";
        db.game.update({
          where: { id: g.id },
          data: { name: "N-Queens Spatial Logic" },
        }).catch(() => {});
      }
      gameMap.set(g.id.toLowerCase(), g.id);
      if (g.code) {
        gameMap.set(g.code.toLowerCase(), g.id);
        const canon = getCanonicalGameCode(g.code);
        if (canon) gameMap.set(canon.toLowerCase(), g.id);
      }
    });

    const records = [];
    for (let idx = 0; idx < cleanGameIds.length; idx++) {
      const input = cleanGameIds[idx];
      const rawId = typeof input === "object" ? String(input.id || input.gameId || input.code || input.slug || "").trim() : String(input).trim();
      const config = typeof input === "object" ? input.config : null;

      const canonCode = getCanonicalGameCode(rawId);
      let targetId =
        gameMap.get(rawId.toLowerCase()) ||
        (canonCode ? gameMap.get(canonCode.toLowerCase()) : null);

      if (!targetId && canonCode) {
        let createdGame = await db.game.findFirst({
          where: { code: canonCode },
        });
        if (!createdGame) {
          const gameNames = {
            ZIP_PATHFINDER: "Zip Pathfinder",
            TANGO: "Tango Deduction",
            MINI_SUDOKU: "Mini Sudoku",
            MAHJONG_TILE_MATCH: "Mahjong Tile Match",
            N_QUEENS: "N-Queens Spatial Logic",
            PIPE_PUZZLE: "Pipe Puzzle",
            SUM_MERGE: "Sum Merge",
            SLIDING_PUZZLE: "Sliding Puzzle",
          };
          createdGame = await db.game.create({
            data: {
              code: canonCode,
              name: gameNames[canonCode] || "Cognitive Game",
              isActive: true,
            },
          });
        } else if (canonCode === "N_QUEENS" && createdGame.name !== "N-Queens Spatial Logic") {
          await db.game.update({
            where: { id: createdGame.id },
            data: { name: "N-Queens Spatial Logic" },
          }).catch(() => {});
          createdGame.name = "N-Queens Spatial Logic";
        }
        targetId = createdGame.id;
        gameMap.set(canonCode.toLowerCase(), targetId);
      }

      if (targetId) {
        records.push({
          assessmentId,
          gameId: targetId,
          sequence: idx + 1,
          weight: 1.0,
          config: config || null,
        });
      }
    }

    if (records.length > 0) {
      await db.assessmentGame.createMany({
        data: records,
        skipDuplicates: true,
      });
    }

    return db.assessmentGame.findMany({
      where: { assessmentId },
    });
  }

  /**
   * Clear All Games from Assessment
   */
  async clearGames(tx, assessmentId) {
    const db = getClient(tx);
    return db.assessmentGame.deleteMany({
      where: {
        assessmentId,
      },
    });
  }

  /**
   * Hard Delete Assessments with Full Relational Cascade (Permanent DB deletion)
   */
  async hardDeleteManyCascade(tx, assessmentIds = []) {
    if (!Array.isArray(assessmentIds) || assessmentIds.length === 0) return 0;
    const db = getClient(tx);

    // 1. Clear Attempt Audit Logs where assessmentId is linked
    await db.attemptAuditLog.updateMany({
      where: { assessmentId: { in: assessmentIds } },
      data: { assessmentId: null },
    });

    // 2. Clear Candidate Verification Sessions
    await db.candidateVerificationSession.deleteMany({
      where: { assessmentId: { in: assessmentIds } },
    });

    // 3. Find and cascade candidate attempts
    const attempts = await db.candidateAttempt.findMany({
      where: { assessmentId: { in: assessmentIds } },
      select: { id: true },
    });
    const attemptIds = attempts.map((a) => a.id);

    if (attemptIds.length > 0) {
      await db.candidateAnswer.deleteMany({
        where: { attemptId: { in: attemptIds } },
      });
      await db.attemptQuestion.deleteMany({
        where: { attemptId: { in: attemptIds } },
      });
      await db.gameAttempt.deleteMany({
        where: { candidateAssessmentId: { in: attemptIds } },
      });
      await db.gameResult.deleteMany({
        where: { candidateAssessmentId: { in: attemptIds } },
      });
      await db.assessmentResult.deleteMany({
        where: { candidateAssessmentId: { in: attemptIds } },
      });
      await db.candidateAttempt.deleteMany({
        where: { id: { in: attemptIds } },
      });
    }

    // 4. Delete candidate invitations
    await db.invitation.deleteMany({
      where: { assessmentId: { in: assessmentIds } },
    });

    // 5. Delete Assessment Questions & Assessment Games
    await db.assessmentQuestion.deleteMany({
      where: { assessmentId: { in: assessmentIds } },
    });
    await db.assessmentGame.deleteMany({
      where: { assessmentId: { in: assessmentIds } },
    });

    // 6. Delete Assessment rows permanently
    const result = await db.assessment.deleteMany({
      where: { id: { in: assessmentIds } },
    });

    return result.count;
  }

  /**
   * Place Assessment into Administrative Quarantine (Distinct from Archive)
   */
  async quarantineAssessment(tx, assessmentId, { reason, evidence, quarantinedById }) {
    const db = getClient(tx);
    const [updated, log] = await Promise.all([
      db.assessment.update({
        where: { id: assessmentId },
        data: { isQuarantined: true },
        select: ASSESSMENT_DETAIL_SELECT,
      }),
      db.assessmentQuarantineLog.create({
        data: {
          assessmentId,
          originalAssessmentId: assessmentId,
          reason: reason || "ADMINISTRATIVE_QUARANTINE",
          evidence: evidence || {},
          quarantinedById: quarantinedById || null,
        },
      }),
    ]);
    return { assessment: updated, quarantineLog: log };
  }

  /**
   * Resolve Quarantine and Record Resolution Audit Event
   */
  async resolveAssessmentQuarantine(tx, assessmentId, { action, targetCompanyId, notes, resolvedById }) {
    const db = getClient(tx);
    const latestLog = await db.assessmentQuarantineLog.findFirst({
      where: { assessmentId },
      orderBy: { quarantinedAt: "desc" },
    });

    let resolution = null;
    if (latestLog) {
      resolution = await db.quarantineResolutionEvent.create({
        data: {
          quarantineLogId: latestLog.id,
          action: action || "RELEASE",
          targetCompanyId: targetCompanyId || null,
          notes: notes || null,
          resolvedById: resolvedById || null,
        },
      });
    }

    const updateData = { isQuarantined: false };
    if (targetCompanyId) {
      updateData.companyId = targetCompanyId;
    }

    const updated = await db.assessment.update({
      where: { id: assessmentId },
      data: updateData,
      select: ASSESSMENT_DETAIL_SELECT,
    });

    return { assessment: updated, resolution };
  }

  /**
   * Duplicate Assessment and its assigned questions and games
   */
  async duplicate(tx, sourceAssessment, { title, createdById, companyId = null }) {
    const db = getClient(tx);
    const newAssessment = await db.assessment.create({
      data: {
        title,
        description: sourceAssessment.description,
        durationMinutes: sourceAssessment.durationMinutes,
        passingScore: sourceAssessment.passingScore,
        maximumScore: sourceAssessment.maximumScore,
        type: sourceAssessment.type,
        status: "DRAFT",
        createdById,
        companyId: companyId || sourceAssessment.companyId || null,
      },
      select: ASSESSMENT_DETAIL_SELECT,
    });

    const questions = sourceAssessment.questions || [];
    if (questions.length > 0) {
      const qRecords = questions.map((item, idx) => ({
        assessmentId: newAssessment.id,
        questionId: item.questionId || item.id,
        orderIndex: item.orderIndex !== undefined ? item.orderIndex : idx,
        points: item.points !== undefined ? item.points : (item.marks || 1),
        negativePoints: item.negativePoints !== undefined ? item.negativePoints : 0.0,
      }));
      await db.assessmentQuestion.createMany({
        data: qRecords,
        skipDuplicates: true,
      });
    }

    const games = sourceAssessment.games || [];
    if (games.length > 0) {
      const gRecords = games.map((item, idx) => ({
        assessmentId: newAssessment.id,
        gameId: item.gameId || item.game?.id,
        sequence: item.sequence !== undefined ? item.sequence : idx + 1,
        weight: item.weight !== undefined ? item.weight : 1.0,
        config: item.config || null,
      })).filter((g) => Boolean(g.gameId));

      if (gRecords.length > 0) {
        await db.assessmentGame.createMany({
          data: gRecords,
          skipDuplicates: true,
        });
      }
    }

    return this.findById(newAssessment.id, { detailed: true }, tx);
  }
}

module.exports = new AssessmentRepository();
