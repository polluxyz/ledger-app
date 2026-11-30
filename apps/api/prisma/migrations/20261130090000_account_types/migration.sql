CREATE TYPE "AccountType" AS ENUM ('CASH', 'BANK', 'CREDIT_CARD', 'STORED_VALUE');
ALTER TABLE "Account" ADD COLUMN "type" "AccountType",
ADD COLUMN "institution" TEXT,
ADD COLUMN "bankAccountLastDigits" TEXT,
ADD COLUMN "statementDay" INTEGER,
ADD COLUMN "paymentDueDay" INTEGER;
UPDATE "Account" SET "type" = 'CASH' WHERE NOT "isTemporary";
ALTER TABLE "Account"
ADD CONSTRAINT "Account_type_matches_temporary" CHECK ("isTemporary" = ("type" IS NULL)),
ADD CONSTRAINT "Account_card_days_only_for_card" CHECK ("type" IS NOT DISTINCT FROM 'CREDIT_CARD' OR ("statementDay" IS NULL AND "paymentDueDay" IS NULL)),
ADD CONSTRAINT "Account_statement_day_range" CHECK ("statementDay" BETWEEN 1 AND 31),
ADD CONSTRAINT "Account_payment_due_day_range" CHECK ("paymentDueDay" BETWEEN 1 AND 31),
ADD CONSTRAINT "Account_institution_allowed_type" CHECK (("type" IS NOT NULL AND "type" IN ('BANK', 'CREDIT_CARD', 'STORED_VALUE')) OR "institution" IS NULL),
ADD CONSTRAINT "Account_institution_format" CHECK ("institution" IS NULL OR ("institution" = btrim("institution") AND char_length("institution") BETWEEN 1 AND 50)),
ADD CONSTRAINT "Account_bank_digits_only_for_bank" CHECK ("type" IS NOT DISTINCT FROM 'BANK' OR "bankAccountLastDigits" IS NULL),
ADD CONSTRAINT "Account_bank_digits_format" CHECK ("bankAccountLastDigits" IS NULL OR "bankAccountLastDigits" ~ '^[0-9]{5,6}$');
