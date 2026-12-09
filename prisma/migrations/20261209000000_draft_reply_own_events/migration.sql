-- AlterTable
ALTER TABLE "IncomingEvent" ADD COLUMN     "aiNote" TEXT,
ADD COLUMN     "draftSource" TEXT,
ADD COLUMN     "mediaId" TEXT,
ADD COLUMN     "needsHumanCheck" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "recommendation" TEXT,
ADD COLUMN     "sentReplyExternalId" TEXT;

-- AlterTable
ALTER TABLE "Template" ADD COLUMN     "disabled" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX "IncomingEvent_sentReplyExternalId_idx" ON "IncomingEvent"("sentReplyExternalId");

-- CreateIndex
CREATE INDEX "IncomingEvent_mediaId_idx" ON "IncomingEvent"("mediaId");
