/**
 * Comment reconciliation — ad copies of a boosted post.
 *
 * Comments left on an ad carry the ad's own media id, so the sweep has to look
 * at those media too or a webhook Meta never delivers is lost for good.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma, queueAdd, readComments } = vi.hoisted(() => ({
  mockPrisma: {
    $queryRaw: vi.fn(),
    automation: { findMany: vi.fn() },
    dmLog: { findMany: vi.fn() },
    operationalEvent: { create: vi.fn() },
  },
  queueAdd: vi.fn(),
  readComments: vi.fn(),
}));
vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({ add: queueAdd }),
}));
vi.mock("@/lib/instagram/provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/instagram/provider")>()),
  createInstagramContext: async () => ({
    provider: "META",
    accessToken: "local-test",
  }),
  getRecentMediaComments: readComments,
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));

import {
  adMediaFor,
  reconcileComments,
} from "../lib/polling/comment-reconciler";

const POST = "18023946917554990";
const AD = "17899788633163100";

describe("adMediaFor", () => {
  beforeEach(() => {
    mockPrisma.$queryRaw.mockReset();
  });

  it("returns the ad media ids seen for the post", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([{ mediaId: AD }]);
    await expect(adMediaFor(POST)).resolves.toEqual([AD]);
  });

  it("never returns the post itself, so it is not swept twice", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([
      { mediaId: AD },
      { mediaId: POST },
    ]);
    await expect(adMediaFor(POST)).resolves.toEqual([AD]);
  });

  it("drops rows without a media id", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([
      { mediaId: null },
      { mediaId: AD },
    ]);
    await expect(adMediaFor(POST)).resolves.toEqual([AD]);
  });

  it("returns nothing when the post was never boosted", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([]);
    await expect(adMediaFor(POST)).resolves.toEqual([]);
  });

  it("swallows a query failure, leaving the post itself still swept", async () => {
    mockPrisma.$queryRaw.mockRejectedValue(new Error("connection lost"));
    await expect(adMediaFor(POST)).resolves.toEqual([]);
  });
});

describe("comment polling does not recreate unsafe sends", () => {
  beforeEach(() => {
    queueAdd.mockReset();
    mockPrisma.operationalEvent.create.mockResolvedValue({});
    mockPrisma.$queryRaw.mockResolvedValue([]);
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        id: "campaign",
        name: "Campaign",
        workspaceId: "workspace",
        postId: POST,
        matchAnyWord: false,
        keywords: ["AI"],
        publicReplyEnabled: true,
        createdAt: new Date("2020-01-01T00:00:00.000Z"),
        instagramAccount: {
          id: "connection",
          instagramId: "owner",
          provider: "META",
          accessToken: "test",
        },
      },
    ]);
    readComments.mockResolvedValue([
      {
        id: "old",
        text: "AI",
        from: { id: "reader" },
        timestamp: new Date().toISOString(),
      },
      {
        id: "new",
        text: "AI",
        from: { id: "another-reader" },
        timestamp: new Date().toISOString(),
      },
    ]);
  });
  it.each([
    { status: "FAILED", attempts: 1, dmDeliveryUnconfirmed: true },
    { status: "FAILED", attempts: 3, dmDeliveryUnconfirmed: false },
    {
      status: "FAILED",
      attempts: 1,
      errorMessage: "MetaApiError 1: An unknown error has occurred.",
    },
    { status: "PENDING", attempts: 1, dmDeliveryUnconfirmed: true },
  ])(
    "leaves an unsafe old comment alone while continuing new comments: %j",
    async (state) => {
      mockPrisma.dmLog.findMany.mockResolvedValue([
        { commentId: "old", publicReplySentAt: new Date(), ...state },
      ]);
      await reconcileComments();
      await reconcileComments();
      expect(queueAdd).toHaveBeenCalledTimes(2);
      for (const [, data] of queueAdd.mock.calls)
        expect(data.commentId).toBe("new");
    },
  );
});

// Custom (motheroohq): a new campaign must not sweep comments left before it
// existed — those may already have been answered privately by another tool,
// which the owner-reply check cannot see.
describe("comment polling starts at the campaign's creation", () => {
  const campaign = (createdAt: Date) => ({
    id: "campaign",
    name: "Campaign",
    workspaceId: "workspace",
    postId: POST,
    matchAnyWord: false,
    keywords: ["AI"],
    publicReplyEnabled: true,
    createdAt,
    instagramAccount: {
      id: "connection",
      instagramId: "owner",
      provider: "META",
      accessToken: "test",
    },
  });

  beforeEach(() => {
    queueAdd.mockReset();
    readComments.mockReset().mockResolvedValue([]);
    mockPrisma.operationalEvent.create.mockResolvedValue({});
    mockPrisma.$queryRaw.mockResolvedValue([]);
    mockPrisma.dmLog.findMany.mockResolvedValue([]);
  });

  it("reads comments only from when a new campaign was created", async () => {
    const createdAt = new Date(Date.now() - 60 * 60 * 1000);
    mockPrisma.automation.findMany.mockResolvedValue([campaign(createdAt)]);

    await reconcileComments();

    expect(readComments).toHaveBeenCalledWith(
      expect.objectContaining({ sinceMs: createdAt.getTime() })
    );
  });

  it("keeps the normal lookback for a campaign older than it", async () => {
    const before = Date.now();
    mockPrisma.automation.findMany.mockResolvedValue([
      campaign(new Date("2020-01-01T00:00:00.000Z")),
    ]);

    await reconcileComments();

    const { sinceMs } = readComments.mock.calls[0][0];
    expect(sinceMs).toBeGreaterThan(new Date("2020-01-02").getTime());
    expect(sinceMs).toBeLessThanOrEqual(before);
  });
});

// Custom (motheroohq): comments that already got their one public reply, or
// were skipped because another tool had replied, are never re-queued.
describe("comment polling never re-queues a comment that is done", () => {
  beforeEach(() => {
    queueAdd.mockReset();
    mockPrisma.operationalEvent.create.mockResolvedValue({});
    mockPrisma.$queryRaw.mockResolvedValue([]);
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        id: "campaign",
        name: "Campaign",
        workspaceId: "workspace",
        postId: POST,
        matchAnyWord: false,
        keywords: ["AI"],
        publicReplyEnabled: true,
        createdAt: new Date("2020-01-01T00:00:00.000Z"),
        instagramAccount: {
          id: "connection",
          instagramId: "owner",
          provider: "META",
          accessToken: "test",
        },
      },
    ]);
    readComments.mockReset().mockResolvedValue([
      { id: "done", text: "AI", from: { id: "reader" }, timestamp: new Date().toISOString() },
      { id: "new", text: "AI", from: { id: "another-reader" }, timestamp: new Date().toISOString() },
    ]);
  });

  it.each([
    // The "couldn't DM you" reply went out after a refused DM.
    { status: "FAILED", attempts: 1, dmDeliveryUnconfirmed: false, publicReplySentAt: new Date() },
    // Another tool had already replied privately.
    { status: "SKIPPED_DEDUP", attempts: 1, dmDeliveryUnconfirmed: false, publicReplySentAt: null },
  ])("leaves it alone: %j", async (state) => {
    mockPrisma.dmLog.findMany.mockResolvedValue([
      { commentId: "done", errorMessage: null, publicReplyDeliveryUnconfirmed: false, ...state },
    ]);

    await reconcileComments();

    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(queueAdd.mock.calls[0][1].commentId).toBe("new");
  });
});
