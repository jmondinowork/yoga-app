BEGIN;

ALTER TABLE "Course" ADD COLUMN "publishedAt" TIMESTAMP(3);

UPDATE "Course"
SET "publishedAt" = "createdAt"
WHERE "isPublished" = true;

COMMIT;
