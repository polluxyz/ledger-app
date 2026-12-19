-- CreateEnum
CREATE TYPE "ImportSourceType" AS ENUM ('PDF', 'IMAGE', 'CSV', 'JSON', 'XLSX');

-- CreateEnum
CREATE TYPE "ImportDateBasis" AS ENUM ('PURCHASE', 'POSTING');

-- CreateEnum
CREATE TYPE "ImportTransactionDisposition" AS ENUM ('CREATED', 'MATCHED');

-- CreateEnum
CREATE TYPE "ImportProposalTarget" AS ENUM ('ACCOUNT', 'CATEGORY');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "IdempotencyOperation" ADD VALUE 'IMPORT_CONFIRM';
ALTER TYPE "IdempotencyOperation" ADD VALUE 'IMPORT_UNDO';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "IdempotencyResultType" ADD VALUE 'IMPORT_CONFIRMATION';
ALTER TYPE "IdempotencyResultType" ADD VALUE 'IMPORT_UNDO';

-- CreateTable
CREATE TABLE "ImportBatch" (
    "id" TEXT NOT NULL,
    "ledgerId" TEXT NOT NULL,
    "uploaderId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ImportBatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ImportConfirmation" (
    "id" TEXT NOT NULL,
    "ledgerId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "acceptedVersion" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ImportConfirmation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ImportConfirmationGroup" (
    "id" TEXT NOT NULL,
    "ledgerId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "confirmationId" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "expectedTransactionCount" INTEGER NOT NULL,
    "protectedAt" TIMESTAMP(3),
    "confirmedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ImportConfirmationGroup_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ImportSourceRow" (
    "id" TEXT NOT NULL,
    "ledgerId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "sourceType" "ImportSourceType" NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "purchaseDate" DATE,
    "postingDate" DATE,
    "dateBasis" "ImportDateBasis",
    "acceptedDate" DATE,
    "acceptedAmount" INTEGER,

    CONSTRAINT "ImportSourceRow_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ImportSourcePosition" (
    "ledgerId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "rowId" TEXT NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "page" INTEGER,
    "row" INTEGER,
    "sheetOrdinal" INTEGER,
    "regionX" INTEGER,
    "regionY" INTEGER,
    "regionWidth" INTEGER,
    "regionHeight" INTEGER,

    CONSTRAINT "ImportSourcePosition_pkey" PRIMARY KEY ("ledgerId","batchId","rowId","ordinal")
);

-- CreateTable
CREATE TABLE "ImportSourceClaim" (
    "ledgerId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "sourceUnitId" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,

    CONSTRAINT "ImportSourceClaim_pkey" PRIMARY KEY ("ledgerId","batchId","sourceUnitId")
);

-- CreateTable
CREATE TABLE "ImportSourceTransaction" (
    "ledgerId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "rowId" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,

    CONSTRAINT "ImportSourceTransaction_pkey" PRIMARY KEY ("ledgerId","batchId","rowId","transactionId")
);

-- CreateTable
CREATE TABLE "ImportGroupTransaction" (
    "ledgerId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,
    "disposition" "ImportTransactionDisposition" NOT NULL,
    "confirmedUpdatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ImportGroupTransaction_pkey" PRIMARY KEY ("ledgerId","batchId","groupId","transactionId")
);

-- CreateTable
CREATE TABLE "ImportProposalResolution" (
    "ledgerId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "proposalId" TEXT NOT NULL,
    "targetType" "ImportProposalTarget" NOT NULL,
    "targetId" TEXT NOT NULL,

    CONSTRAINT "ImportProposalResolution_pkey" PRIMARY KEY ("ledgerId","batchId","proposalId")
);

-- CreateTable
CREATE TABLE "ImportUndo" (
    "id" TEXT NOT NULL,
    "ledgerId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "transactionIds" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ImportUndo_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ImportBatch_ledgerId_uploaderId_createdAt_id_idx" ON "ImportBatch"("ledgerId", "uploaderId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "ImportBatch_uploaderId_idx" ON "ImportBatch"("uploaderId");

-- CreateIndex
CREATE UNIQUE INDEX "ImportBatch_ledgerId_id_key" ON "ImportBatch"("ledgerId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ImportBatch_ledgerId_uploaderId_id_key" ON "ImportBatch"("ledgerId", "uploaderId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ImportConfirmation_ledgerId_batchId_id_key" ON "ImportConfirmation"("ledgerId", "batchId", "id");

-- CreateIndex
CREATE INDEX "ImportConfirmationGroup_ledgerId_batchId_confirmationId_idx" ON "ImportConfirmationGroup"("ledgerId", "batchId", "confirmationId");

-- CreateIndex
CREATE UNIQUE INDEX "ImportConfirmationGroup_ledgerId_batchId_groupId_key" ON "ImportConfirmationGroup"("ledgerId", "batchId", "groupId");

-- CreateIndex
CREATE UNIQUE INDEX "ImportSourceRow_ledgerId_batchId_id_key" ON "ImportSourceRow"("ledgerId", "batchId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ImportSourceRow_ledgerId_batchId_documentId_ordinal_key" ON "ImportSourceRow"("ledgerId", "batchId", "documentId", "ordinal");

-- CreateIndex
CREATE INDEX "ImportSourceClaim_ledgerId_batchId_groupId_idx" ON "ImportSourceClaim"("ledgerId", "batchId", "groupId");

-- CreateIndex
CREATE INDEX "ImportSourceTransaction_transactionId_ledgerId_idx" ON "ImportSourceTransaction"("transactionId", "ledgerId");

-- CreateIndex
CREATE INDEX "ImportGroupTransaction_transactionId_ledgerId_idx" ON "ImportGroupTransaction"("transactionId", "ledgerId");

-- CreateIndex
CREATE INDEX "ImportUndo_ledgerId_batchId_requestId_idx" ON "ImportUndo"("ledgerId", "batchId", "requestId");

-- CreateIndex
CREATE UNIQUE INDEX "ImportUndo_ledgerId_batchId_groupId_key" ON "ImportUndo"("ledgerId", "batchId", "groupId");

-- AddForeignKey
ALTER TABLE "ImportBatch" ADD CONSTRAINT "ImportBatch_ledgerId_fkey" FOREIGN KEY ("ledgerId") REFERENCES "Ledger"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImportBatch" ADD CONSTRAINT "ImportBatch_uploaderId_fkey" FOREIGN KEY ("uploaderId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImportConfirmation" ADD CONSTRAINT "ImportConfirmation_ledgerId_batchId_fkey" FOREIGN KEY ("ledgerId", "batchId") REFERENCES "ImportBatch"("ledgerId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImportConfirmationGroup" ADD CONSTRAINT "ImportConfirmationGroup_ledgerId_batchId_confirmationId_fkey" FOREIGN KEY ("ledgerId", "batchId", "confirmationId") REFERENCES "ImportConfirmation"("ledgerId", "batchId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImportSourceRow" ADD CONSTRAINT "ImportSourceRow_ledgerId_batchId_fkey" FOREIGN KEY ("ledgerId", "batchId") REFERENCES "ImportBatch"("ledgerId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImportSourcePosition" ADD CONSTRAINT "ImportSourcePosition_ledgerId_batchId_rowId_fkey" FOREIGN KEY ("ledgerId", "batchId", "rowId") REFERENCES "ImportSourceRow"("ledgerId", "batchId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImportSourceClaim" ADD CONSTRAINT "ImportSourceClaim_ledgerId_batchId_groupId_fkey" FOREIGN KEY ("ledgerId", "batchId", "groupId") REFERENCES "ImportConfirmationGroup"("ledgerId", "batchId", "groupId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImportSourceTransaction" ADD CONSTRAINT "ImportSourceTransaction_ledgerId_batchId_rowId_fkey" FOREIGN KEY ("ledgerId", "batchId", "rowId") REFERENCES "ImportSourceRow"("ledgerId", "batchId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImportSourceTransaction" ADD CONSTRAINT "ImportSourceTransaction_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "Transaction"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImportGroupTransaction" ADD CONSTRAINT "ImportGroupTransaction_ledgerId_batchId_groupId_fkey" FOREIGN KEY ("ledgerId", "batchId", "groupId") REFERENCES "ImportConfirmationGroup"("ledgerId", "batchId", "groupId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImportGroupTransaction" ADD CONSTRAINT "ImportGroupTransaction_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "Transaction"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImportProposalResolution" ADD CONSTRAINT "ImportProposalResolution_ledgerId_batchId_fkey" FOREIGN KEY ("ledgerId", "batchId") REFERENCES "ImportBatch"("ledgerId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImportUndo" ADD CONSTRAINT "ImportUndo_ledgerId_batchId_groupId_fkey" FOREIGN KEY ("ledgerId", "batchId", "groupId") REFERENCES "ImportConfirmationGroup"("ledgerId", "batchId", "groupId") ON DELETE CASCADE ON UPDATE CASCADE;
