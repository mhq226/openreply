import type { Prisma } from "@/app/generated/prisma/client";
import { TRACKED_LINK_ORDER } from "@/lib/tracking/link-order";
import { generateTrackedLinkSlug } from "@/lib/tracking/server";

// The primary button's title is stored on the campaign as `linkButtonLabel`,
// so the primary link's own label is only a placeholder. Every later link
// stores its button title in `label`.
export const PRIMARY_LINK_LABEL = "Primary campaign link";
export const DEFAULT_LINK_BUTTON_LABEL = "Open link";

type LinkFields = {
  // For each URL: a URL sets the link, an empty string removes it, and null or
  // undefined leaves it untouched.
  primaryUrl?: string | null;
  secondaryUrl?: string | null;
  secondaryLabel?: string | null;
  tertiaryUrl?: string | null;
  tertiaryLabel?: string | null;
};

/**
 * The tracked links for a new campaign, numbered in button order.
 */
export function buildInitialCampaignLinks({
  workspaceId,
  primaryUrl,
  secondaryUrl,
  secondaryLabel,
  tertiaryUrl,
  tertiaryLabel,
}: LinkFields & { workspaceId: string }) {
  const links: {
    workspaceId: string;
    slug: string;
    label: string;
    destinationUrl: string;
  }[] = [];

  if (primaryUrl) {
    links.push({
      workspaceId,
      slug: generateTrackedLinkSlug(),
      label: PRIMARY_LINK_LABEL,
      destinationUrl: primaryUrl,
    });
  }
  if (secondaryUrl) {
    links.push({
      workspaceId,
      slug: generateTrackedLinkSlug(),
      label: secondaryLabel?.trim() || DEFAULT_LINK_BUTTON_LABEL,
      destinationUrl: secondaryUrl,
    });
  }
  if (tertiaryUrl) {
    links.push({
      workspaceId,
      slug: generateTrackedLinkSlug(),
      label: tertiaryLabel?.trim() || DEFAULT_LINK_BUTTON_LABEL,
      destinationUrl: tertiaryUrl,
    });
  }

  return links.map((link, position) => ({ ...link, position }));
}

type StoredLink = { id: string; position: number };

/**
 * Apply a campaign save to its tracked links. The first link is the primary
 * button, the second and third are the second and third buttons, and any after
 * that are kept as they are.
 *
 * The links are read once, before anything is written, and every change
 * targets a link by id. Reading them again after a write is what used to go
 * wrong: an update moves a row on disk, so when both links shared a createdAt
 * the second read could return them swapped, and the second button's URL was
 * written over the first link.
 *
 * Positions are then renumbered to match the result, which closes the gap a
 * removed link leaves and repairs links an older build wrote without one.
 *
 * Call it in the same transaction as the campaign update, after it. That
 * update locks the campaign row until the transaction ends, so two saves of
 * one campaign run one after the other and cannot both create the same
 * missing link.
 */
export async function syncCampaignLinks(
  tx: Prisma.TransactionClient,
  {
    workspaceId,
    automationId,
    primaryUrl,
    secondaryUrl,
    secondaryLabel,
    tertiaryUrl,
    tertiaryLabel,
  }: LinkFields & { workspaceId: string; automationId: string }
) {
  const primaryChanged = primaryUrl !== undefined && primaryUrl !== null;
  const secondaryChanged = secondaryUrl !== undefined && secondaryUrl !== null;
  const tertiaryChanged = tertiaryUrl !== undefined && tertiaryUrl !== null;
  if (!primaryChanged && !secondaryChanged && !tertiaryChanged) return;

  const [primary, ...others] = await tx.trackedLink.findMany({
    where: { automationId },
    orderBy: TRACKED_LINK_ORDER,
    select: { id: true, position: true, destinationUrl: true, label: true },
  });
  const extras = others.slice(0, 2);
  const rest = others.slice(2);

  let first: StoredLink | undefined = primary;
  if (primaryChanged) {
    if (primaryUrl === "") {
      if (primary) {
        await tx.trackedLink.delete({ where: { id: primary.id } });
      }
      first = undefined;
    } else if (primary) {
      await tx.trackedLink.update({
        where: { id: primary.id },
        data: { destinationUrl: primaryUrl },
      });
    } else {
      first = await tx.trackedLink.create({
        data: {
          workspaceId,
          automationId,
          slug: generateTrackedLinkSlug(),
          label: PRIMARY_LINK_LABEL,
          destinationUrl: primaryUrl,
          position: 0,
        },
        select: { id: true, position: true },
      });
    }
  }

  // The second and third buttons are reconciled together. For each slot a URL
  // sets it, "" clears it, and null/undefined keeps what is stored. What
  // remains is compacted in order (clearing the second lets the third move
  // up), reusing existing rows by id so their click history is kept, and
  // deleting only the rows no longer needed.
  let kept: StoredLink[] = extras;
  if (secondaryChanged || tertiaryChanged) {
    type Slot = { destinationUrl: string; label: string };
    const slot = (
      changed: boolean,
      url: string | null | undefined,
      label: string | null | undefined,
      existing: (typeof extras)[number] | undefined
    ): Slot | null => {
      if (!changed) {
        return existing
          ? {
              destinationUrl: existing.destinationUrl,
              label: existing.label || DEFAULT_LINK_BUTTON_LABEL,
            }
          : null;
      }
      return url
        ? { destinationUrl: url, label: label?.trim() || DEFAULT_LINK_BUTTON_LABEL }
        : null;
    };
    const desired = [
      slot(secondaryChanged, secondaryUrl, secondaryLabel, extras[0]),
      slot(tertiaryChanged, tertiaryUrl, tertiaryLabel, extras[1]),
    ].filter((d): d is Slot => d !== null);

    kept = [];
    for (let i = 0; i < 2; i++) {
      const want = desired[i];
      const have = extras[i];
      if (want && have) {
        if (
          have.destinationUrl !== want.destinationUrl ||
          have.label !== want.label
        ) {
          await tx.trackedLink.update({ where: { id: have.id }, data: want });
        }
        kept.push(have);
      } else if (want) {
        kept.push(
          await tx.trackedLink.create({
            data: {
              workspaceId,
              automationId,
              slug: generateTrackedLinkSlug(),
              ...want,
              // Renumbered below; this only has to sort after what exists.
              position: (first ? 1 : 0) + i,
            },
            select: { id: true, position: true },
          })
        );
      } else if (have) {
        await tx.trackedLink.delete({ where: { id: have.id } });
      }
    }
  }

  const ordered = [first, ...kept, ...rest].filter(
    (link): link is StoredLink => link !== undefined
  );
  for (const [position, link] of ordered.entries()) {
    if (link.position !== position) {
      await tx.trackedLink.update({
        where: { id: link.id },
        data: { position },
      });
    }
  }
}
