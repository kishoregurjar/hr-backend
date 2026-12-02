"use strict";

const { NotFoundError, ConflictError, BadRequestError } = require("../../common/errors");
const repository = require("./game.super-admin.repository");
const mapper = require("./game.super-admin.mapper");
const {
  getGameMetadataByCode,
  getGameMetadataBySlug,
  getAllGameMetadata,
} = require("./game.registry");
const { GAME_SUPER_ADMIN_CONSTANTS } = require("./game.super-admin.constants");

// In-memory status store for zero-migration DB fallback
const inMemoryGameStatus = new Map();

// Short-lived in-memory cache for read-heavy game status/metadata lookups (invalidated on write)
const GAME_CACHE_TTL_MS = 30 * 1000;
const gameCache = new Map();

function clearGameCache() {
  gameCache.clear();
}

async function listGames() {
  const dbGames = (await repository.findAllGames()) || [];
  const allMetadata = getAllGameMetadata();

  const dbGameMap = new Map();
  dbGames.forEach((g) => {
    if (g.code) dbGameMap.set(String(g.code).toLowerCase(), g);
    if (g.id) dbGameMap.set(String(g.id).toLowerCase(), g);
  });

  return allMetadata.map((metadata) => {
    const codeKey = String(metadata.code || metadata.slug || "").toLowerCase();
    const idKey = String(metadata.id || "").toLowerCase();
    const dbMatch = dbGameMap.get(codeKey) || dbGameMap.get(idKey);

    const memoryStatus = inMemoryGameStatus.get(metadata.code) ?? inMemoryGameStatus.get(metadata.id) ?? true;

    const gameEntity = dbMatch || {
      id: metadata.id,
      code: metadata.code,
      name: metadata.name,
      description: metadata.description,
      isActive: memoryStatus,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    return mapper.mapGame(gameEntity, metadata);
  });
}

async function getGame(gameId) {
  const cacheKey = String(gameId || "").toLowerCase();
  const cached = cacheKey ? gameCache.get(cacheKey) : null;
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const dbGame = await repository.findGameById(gameId);
  const metadata = getGameMetadataByCode(gameId) || getGameMetadataBySlug(gameId);

  if (!dbGame && !metadata) {
    throw new NotFoundError("Game not found", GAME_SUPER_ADMIN_CONSTANTS.ERROR_CODES.GAME_NOT_FOUND);
  }

  const mapped = dbGame
    ? mapper.mapGame(dbGame, metadata)
    : mapper.mapGame(
        {
          id: metadata.id,
          code: metadata.code,
          name: metadata.name,
          description: metadata.description,
          isActive: inMemoryGameStatus.get(metadata.code) ?? inMemoryGameStatus.get(metadata.id) ?? true,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        metadata
      );

  if (cacheKey) {
    gameCache.set(cacheKey, { data: mapped, expiresAt: Date.now() + GAME_CACHE_TTL_MS });
  }

  return mapped;
}

async function updateGameStatus(gameId, isActive) {
  clearGameCache();
  let dbGame = await repository.findGameById(gameId);
  const metadata = getGameMetadataByCode(gameId) || getGameMetadataBySlug(gameId);

  if (!dbGame && !metadata) {
    throw new NotFoundError("Game not found", GAME_SUPER_ADMIN_CONSTANTS.ERROR_CODES.GAME_NOT_FOUND);
  }

  const currentIsActive = dbGame
    ? dbGame.isActive
    : (inMemoryGameStatus.get(metadata?.code) ?? inMemoryGameStatus.get(metadata?.id) ?? true);

  if (currentIsActive === isActive) {
    throw new ConflictError(
      "Game is already in the requested status",
      GAME_SUPER_ADMIN_CONSTANTS.ERROR_CODES.GAME_ALREADY_IN_STATUS
    );
  }

  // Update or upsert in database
  dbGame = await repository.updateGameStatus(gameId, isActive, metadata);

  // Update in-memory status map as sync fallback
  const key = metadata?.code || metadata?.id || gameId;
  inMemoryGameStatus.set(key, isActive);
  if (metadata?.id) inMemoryGameStatus.set(metadata.id, isActive);
  if (metadata?.code) inMemoryGameStatus.set(metadata.code, isActive);

  // Cascade global status to all company configs in DB
  try {
    const targetGameId = dbGame?.id || metadata?.id || gameId;
    if (prisma.companyGameConfig && targetGameId) {
      await prisma.companyGameConfig.updateMany({
        where: {
          OR: [
            { gameId: targetGameId },
            { game: { code: metadata?.code || gameId } },
          ],
        },
        data: { status: isActive ? "Active" : "Inactive" },
      });
    }
  } catch (err) {
    console.error("Failed to cascade global game status to company configs in DB:", err);
  }

  return mapper.mapGame(
    dbGame || {
      id: metadata?.id || gameId,
      code: metadata?.code || gameId,
      name: metadata?.name || gameId,
      description: metadata?.description || null,
      isActive,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    metadata
  );
}

function getInMemoryGameStatusMap() {
  return inMemoryGameStatus;
}

const { prisma } = require("../../config/prisma");

async function getCompanyGameConfigs(companyId) {
  const games = await listGames();
  if (!companyId) return games;

  const configs = await prisma.companyGameConfig.findMany({
    where: { companyId },
    include: { game: true },
  });

  const configMap = new Map();
  configs.forEach((c) => {
    if (c.gameId) configMap.set(String(c.gameId).toLowerCase(), c);
    if (c.game?.code) configMap.set(String(c.game.code).toLowerCase(), c);
    if (c.game?.id) configMap.set(String(c.game.id).toLowerCase(), c);
  });

  return games.map((game) => {
    const gameIdKey = String(game.id || "").toLowerCase();
    const gameCodeKey = String(game.code || "").toLowerCase();
    const gameSlugKey = String(game.slug || "").toLowerCase();

    const savedConfig =
      configMap.get(gameIdKey) ||
      configMap.get(gameCodeKey) ||
      configMap.get(gameSlugKey);

    const isCompanyActive = savedConfig ? (savedConfig.status === "Active" || savedConfig.status === "ACTIVE") : true;
    const finalIsActive = Boolean(game.isActive) && isCompanyActive;

    return {
      ...game,
      isActive: finalIsActive,
      isCompanyActive,
      companyStatus: savedConfig ? savedConfig.status : "Active",
    };
  });
}

async function updateCompanyGameStatus(companyId, gameId, status) {
  if (!companyId || !gameId) {
    throw new BadRequestError("Company ID and Game ID are required.");
  }

  clearGameCache();

  const normalizedStatus = status === "Active" || status === true ? "Active" : "Inactive";
  
  // Find or create Game in DB
  let dbGame = await prisma.game.findFirst({
    where: { OR: [{ id: gameId }, { code: gameId }] },
  });

  if (!dbGame) {
    const metadata = getGameMetadataByCode(gameId) || getGameMetadataBySlug(gameId);
    if (!metadata) throw new NotFoundError("Game not found");
    
    dbGame = await prisma.game.create({
      data: {
        id: metadata.id,
        code: metadata.code,
        name: metadata.name,
        description: metadata.description,
        isActive: true,
      },
    });
  }

  const updatedConfig = await prisma.companyGameConfig.upsert({
    where: {
      companyId_gameId: {
        companyId,
        gameId: dbGame.id,
      },
    },
    create: {
      companyId,
      gameId: dbGame.id,
      status: normalizedStatus,
    },
    update: {
      status: normalizedStatus,
    },
  });

  return updatedConfig;
}

async function bulkUpdateCompanyGameStatus(companyIds, gameId, status) {
  if (!Array.isArray(companyIds) || companyIds.length === 0 || !gameId) {
    throw new BadRequestError("Valid companyIds array and gameId are required.");
  }

  clearGameCache();

  const normalizedStatus = status === "Active" || status === true ? "Active" : "Inactive";

  // Find or create Game in DB
  let dbGame = await prisma.game.findFirst({
    where: { OR: [{ id: gameId }, { code: gameId }] },
  });

  if (!dbGame) {
    const metadata = getGameMetadataByCode(gameId) || getGameMetadataBySlug(gameId);
    if (!metadata) throw new NotFoundError("Game not found");

    dbGame = await prisma.game.create({
      data: {
        id: metadata.id,
        code: metadata.code,
        name: metadata.name,
        description: metadata.description,
        isActive: true,
      },
    });
  }

  // Execute bulk upsert inside Prisma transaction
  const results = await prisma.$transaction(
    companyIds.map((cId) =>
      prisma.companyGameConfig.upsert({
        where: {
          companyId_gameId: {
            companyId: cId,
            gameId: dbGame.id,
          },
        },
        create: {
          companyId: cId,
          gameId: dbGame.id,
          status: normalizedStatus,
        },
        update: {
          status: normalizedStatus,
        },
      })
    )
  );

  return {
    gameId: dbGame.id,
    companyIds,
    status: normalizedStatus,
    updatedCount: results.length,
  };
}

module.exports = {
  listGames,
  getGame,
  updateGameStatus,
  getInMemoryGameStatusMap,
  getCompanyGameConfigs,
  updateCompanyGameStatus,
  bulkUpdateCompanyGameStatus,
};


