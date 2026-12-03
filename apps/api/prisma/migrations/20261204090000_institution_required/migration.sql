ALTER TABLE "Account" ADD CONSTRAINT "Account_institution_required" CHECK ("type" IS NULL OR "type" NOT IN ('BANK', 'CREDIT_CARD') OR "institutionId" IS NOT NULL);
