-- AlterTable
ALTER TABLE "epic_auth_sessions" ADD COLUMN     "purpose" TEXT NOT NULL DEFAULT 'patient',
ADD COLUMN     "return_to" TEXT;

-- CreateTable
CREATE TABLE "epic_clinician_tokens" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "access_token" TEXT NOT NULL,
    "scope" TEXT NOT NULL DEFAULT '',
    "fhir_base_url" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "epic_clinician_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "epic_patient_links" (
    "id" TEXT NOT NULL,
    "patient_id" TEXT NOT NULL,
    "fhir_base_url" TEXT NOT NULL,
    "epic_patient_id" TEXT NOT NULL,
    "linked_by_user_id" TEXT NOT NULL,
    "linked_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "epic_patient_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "epic_note_exports" (
    "id" TEXT NOT NULL,
    "instruction_id" TEXT NOT NULL,
    "instruction_version" INTEGER NOT NULL,
    "action" TEXT NOT NULL DEFAULT 'create',
    "patient_id" TEXT NOT NULL,
    "fhir_base_url" TEXT NOT NULL,
    "epic_patient_id" TEXT NOT NULL,
    "encounter_id" TEXT NOT NULL,
    "document_reference_id" TEXT,
    "content_hash" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "failure_reason" TEXT,
    "actor_user_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMP(3),

    CONSTRAINT "epic_note_exports_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "epic_clinician_tokens_user_id_key" ON "epic_clinician_tokens"("user_id");

-- CreateIndex
CREATE INDEX "epic_clinician_tokens_expires_at_idx" ON "epic_clinician_tokens"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "epic_patient_links_patient_id_fhir_base_url_key" ON "epic_patient_links"("patient_id", "fhir_base_url");

-- CreateIndex
CREATE INDEX "epic_note_exports_instruction_id_created_at_idx" ON "epic_note_exports"("instruction_id", "created_at");

-- CreateIndex
CREATE INDEX "epic_note_exports_patient_id_idx" ON "epic_note_exports"("patient_id");

-- AddForeignKey
ALTER TABLE "epic_patient_links" ADD CONSTRAINT "epic_patient_links_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "epic_note_exports" ADD CONSTRAINT "epic_note_exports_instruction_id_fkey" FOREIGN KEY ("instruction_id") REFERENCES "care_instructions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

