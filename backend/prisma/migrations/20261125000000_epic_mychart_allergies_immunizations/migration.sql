-- AlterTable
ALTER TABLE "patient_health_connections" ADD COLUMN     "external_patient_id" TEXT,
ADD COLUMN     "fhir_base_url" TEXT,
ADD COLUMN     "source" TEXT NOT NULL DEFAULT 'fasten';

-- CreateTable
CREATE TABLE "patient_health_allergies" (
    "id" TEXT NOT NULL,
    "connection_id" TEXT NOT NULL,
    "patient_id" TEXT NOT NULL,
    "fhir_id" TEXT,
    "code" TEXT,
    "substance" TEXT,
    "clinical_status" TEXT,
    "criticality" TEXT,
    "reaction" TEXT,
    "recorded_at" TIMESTAMP(3),
    "raw_resource" JSONB,

    CONSTRAINT "patient_health_allergies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "patient_health_immunizations" (
    "id" TEXT NOT NULL,
    "connection_id" TEXT NOT NULL,
    "patient_id" TEXT NOT NULL,
    "fhir_id" TEXT,
    "code" TEXT,
    "vaccine" TEXT,
    "status" TEXT,
    "occurrence_at" TIMESTAMP(3),
    "dose_number" TEXT,
    "raw_resource" JSONB,

    CONSTRAINT "patient_health_immunizations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "epic_auth_sessions" (
    "id" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "code_verifier" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "used_at" TIMESTAMP(3),

    CONSTRAINT "epic_auth_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "patient_health_allergies_connection_id_idx" ON "patient_health_allergies"("connection_id");

-- CreateIndex
CREATE INDEX "patient_health_allergies_patient_id_idx" ON "patient_health_allergies"("patient_id");

-- CreateIndex
CREATE INDEX "patient_health_immunizations_connection_id_idx" ON "patient_health_immunizations"("connection_id");

-- CreateIndex
CREATE INDEX "patient_health_immunizations_patient_id_idx" ON "patient_health_immunizations"("patient_id");

-- CreateIndex
CREATE UNIQUE INDEX "epic_auth_sessions_state_key" ON "epic_auth_sessions"("state");

-- CreateIndex
CREATE INDEX "epic_auth_sessions_user_id_idx" ON "epic_auth_sessions"("user_id");

-- CreateIndex
CREATE INDEX "epic_auth_sessions_expires_at_idx" ON "epic_auth_sessions"("expires_at");

-- AddForeignKey
ALTER TABLE "patient_health_allergies" ADD CONSTRAINT "patient_health_allergies_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "patient_health_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_health_allergies" ADD CONSTRAINT "patient_health_allergies_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_health_immunizations" ADD CONSTRAINT "patient_health_immunizations_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "patient_health_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_health_immunizations" ADD CONSTRAINT "patient_health_immunizations_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

