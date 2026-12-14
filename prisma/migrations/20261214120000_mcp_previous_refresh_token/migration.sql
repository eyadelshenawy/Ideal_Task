-- AlterTable
ALTER TABLE "McpToken" ADD COLUMN     "prevRefreshHash" TEXT,
ADD COLUMN     "prevRefreshValidUntil" TIMESTAMP(3);

-- CreateIndex
CREATE UNIQUE INDEX "McpToken_prevRefreshHash_key" ON "McpToken"("prevRefreshHash");
