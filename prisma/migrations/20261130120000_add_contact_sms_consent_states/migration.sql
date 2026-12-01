CREATE TABLE "contact_sms_consent_states" (
    "contactId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "state" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "contact_sms_consent_states_pkey" PRIMARY KEY ("contactId")
);
