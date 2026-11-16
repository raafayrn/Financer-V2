-- AlterTable
ALTER TABLE "ExpenseIngestion" ADD COLUMN "externalId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "ExpenseIngestion_userId_externalId_key" ON "ExpenseIngestion"("userId", "externalId");
