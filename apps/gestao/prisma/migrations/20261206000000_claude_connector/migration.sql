-- Conector do Claude: token próprio (hash, final para exibir e último uso) e filtro de lançamentos por categoria.
-- AlterTable
ALTER TABLE "AiSettings" ADD COLUMN     "claudeTokenHash" TEXT,
ADD COLUMN     "claudeTokenHint" TEXT,
ADD COLUMN     "claudeTokenUsedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "FinancialEntry_category_dueDate_idx" ON "FinancialEntry"("category", "dueDate");
