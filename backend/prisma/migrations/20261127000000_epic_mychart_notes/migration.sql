-- CreateTable
CREATE TABLE "patient_health_notes" (
    "id" TEXT NOT NULL,
    "connection_id" TEXT NOT NULL,
    "patient_id" TEXT NOT NULL,
    "fhir_id" TEXT,
    "title" TEXT,
    "note_type" TEXT,
    "status" TEXT,
    "doc_status" TEXT,
    "author" TEXT,
    "recorded_at" TIMESTAMP(3),
    "text" TEXT,
    "from_clearcare" BOOLEAN NOT NULL DEFAULT false,
    "raw_resource" JSONB,

    CONSTRAINT "patient_health_notes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "patient_health_notes_connection_id_idx" ON "patient_health_notes"("connection_id");

-- CreateIndex
CREATE INDEX "patient_health_notes_patient_id_idx" ON "patient_health_notes"("patient_id");

-- AddForeignKey
ALTER TABLE "patient_health_notes" ADD CONSTRAINT "patient_health_notes_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "patient_health_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_health_notes" ADD CONSTRAINT "patient_health_notes_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE CASCADE ON UPDATE CASCADE;
