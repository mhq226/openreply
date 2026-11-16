-- Custom (motheroohq): optional public reply posted ONLY when the DM could not
-- be delivered. Additive columns with defaults; existing rows are unchanged.
ALTER TABLE "Automation" ADD COLUMN "dmFailedReplyEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Automation" ADD COLUMN "dmFailedReplyMessages" TEXT[] NOT NULL DEFAULT '{}';
