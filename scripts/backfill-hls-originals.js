#!/usr/bin/env node
'use strict';

/**
 * Safe Backfill Script: Preserve Verified Original S3 Keys for HLS-Converted Classes
 *
 * Usage:
 *   node scripts/backfill-hls-originals.js            # DRY RUN (default - no DB writes)
 *   node scripts/backfill-hls-originals.js --apply    # Apply verified non-ambiguous updates
 *
 * Safety guarantees:
 * - Never runs automatically against production.
 * - Dry-run mode by default; requires explicit `--apply` flag to write to MongoDB.
 * - Uses S3 HeadObject validation to confirm unambiguous `.mp4` or `.mov` original existence.
 * - Skips ambiguous matches (e.g. if both `.mp4` and `.mov` exist in S3).
 * - Never modifies `videoUrl` (student HLS playback remains intact).
 * - Idempotent: only updates classes missing `originalVideoUrl`.
 */

require('dotenv').config();
const { ObjectId } = require('mongodb');
const db = require('../config/connection');
const collection = require('../config/collections');
const { headS3Object } = require('../config/s3-storage');
const {
  isPlaylistManifestPath,
  resolveLegacyHlsOriginal,
} = require('../Helpers/download-source-helper');

const runBackfill = async ({
  database,
  apply = false,
  headFn = headS3Object,
  log = console.log,
} = {}) => {
  if (!database) {
    throw new Error('Database connection is required.');
  }

  const coursesCol = database.collection(collection.COURSE_COLLECTION);
  const cursor = coursesCol.find(
    {
      'chapters.classes.videoUrl': /\.m3u8(\?.*)?$/i,
    },
    {
      projection: {
        _id: 1,
        name: 1,
        type: 1,
        chapters: 1,
      },
    }
  );

  const summary = {
    mode: apply ? 'APPLY' : 'DRY_RUN',
    scannedCourses: 0,
    candidateHlsClasses: 0,
    alreadyPopulated: 0,
    verifiedMatchable: 0,
    updatedClasses: 0,
    ambiguousSkipped: 0,
    conflictSkipped: 0,
    missingOriginal: 0,
    transientErrors: 0,
    details: [],
  };

  while (await cursor.hasNext()) {
    const course = await cursor.next();
    summary.scannedCourses += 1;
    const chapters = Array.isArray(course?.chapters) ? course.chapters : [];

    for (const chapter of chapters) {
      const classes = Array.isArray(chapter?.classes) ? chapter.classes : [];
      for (const cls of classes) {
        if (!cls || !isPlaylistManifestPath(cls.videoUrl)) continue;
        summary.candidateHlsClasses += 1;

        if (cls.originalVideoUrl && !isPlaylistManifestPath(cls.originalVideoUrl)) {
          summary.alreadyPopulated += 1;
          continue;
        }

        const resolution = await resolveLegacyHlsOriginal(cls.videoUrl, headFn);
        if (resolution.found && resolution.key) {
          summary.verifiedMatchable += 1;
          if (apply) {
            const updateResult = await coursesCol.updateOne(
              {
                _id: new ObjectId(course._id),
              },
              {
                $set: {
                  'chapters.$[ch].classes.$[cls].originalVideoUrl': resolution.key,
                  ...(resolution.sizeBytes && !cls.videoSizeBytes
                    ? { 'chapters.$[ch].classes.$[cls].videoSizeBytes': resolution.sizeBytes }
                    : {}),
                },
              },
              {
                arrayFilters: [
                  { 'ch.uniqueCode': chapter.uniqueCode },
                  {
                    'cls._id': cls._id,
                    'cls.videoUrl': cls.videoUrl,
                    ...(cls.videoSource !== undefined ? { 'cls.videoSource': cls.videoSource } : {}),
                    $or: [
                      { 'cls.originalVideoUrl': { $exists: false } },
                      { 'cls.originalVideoUrl': null },
                      { 'cls.originalVideoUrl': '' },
                    ],
                  },
                ],
              }
            );
            if (updateResult?.modifiedCount > 0) {
              summary.updatedClasses += 1;
              summary.details.push({
                courseId: String(course._id),
                courseName: course.name,
                chapterCode: chapter.uniqueCode,
                classId: String(cls._id),
                classTitle: cls.title,
                status: 'UPDATED',
                resolvedOriginalKey: resolution.key,
                sizeBytes: resolution.sizeBytes ?? null,
              });
            } else {
              summary.conflictSkipped += 1;
              summary.details.push({
                courseId: String(course._id),
                courseName: course.name,
                chapterCode: chapter.uniqueCode,
                classId: String(cls._id),
                classTitle: cls.title,
                status: 'CONFLICT_SKIPPED',
              });
            }
          } else {
            summary.details.push({
              courseId: String(course._id),
              courseName: course.name,
              chapterCode: chapter.uniqueCode,
              classId: String(cls._id),
              classTitle: cls.title,
              status: 'WOULD_UPDATE',
              resolvedOriginalKey: resolution.key,
              sizeBytes: resolution.sizeBytes ?? null,
            });
          }
        } else if (resolution.ambiguous) {
          summary.ambiguousSkipped += 1;
          summary.details.push({
            courseId: String(course._id),
            chapterCode: chapter.uniqueCode,
            classId: String(cls._id),
            classTitle: cls.title,
            status: 'AMBIGUOUS_SKIPPED',
          });
        } else if (resolution.reason === 'PROVIDER_TEMPORARILY_UNAVAILABLE') {
          summary.transientErrors += 1;
          summary.details.push({
            courseId: String(course._id),
            chapterCode: chapter.uniqueCode,
            classId: String(cls._id),
            classTitle: cls.title,
            status: 'TRANSIENT_S3_ERROR',
          });
        } else {
          summary.missingOriginal += 1;
          summary.details.push({
            courseId: String(course._id),
            chapterCode: chapter.uniqueCode,
            classId: String(cls._id),
            classTitle: cls.title,
            status: 'MISSING_ORIGINAL',
          });
        }
      }
    }
  }

  log('[Backfill HLS Originals Summary]', JSON.stringify(summary, null, 2));
  return summary;
};

if (require.main === module) {
  const args = new Set(process.argv.slice(2));
  if (args.has('--help') || args.has('-h')) {
    console.log('Usage: node scripts/backfill-hls-originals.js [--apply]');
    console.log('Default is --dry-run (read-only). Pass --apply only after verifying backup & S3 permissions.');
    process.exit(0);
  }

  const apply = args.has('--apply');
  db.connect(async (err) => {
    if (err) {
      console.error('❌ Database connection failed:', err.message);
      process.exit(1);
    }
    try {
      await runBackfill({ database: db.get(), apply });
      process.exit(0);
    } catch (runErr) {
      console.error('❌ Backfill failed:', runErr.message);
      process.exit(1);
    } finally {
      if (typeof db.close === 'function') {
        await db.close().catch(() => {});
      }
    }
  });
}

module.exports = { runBackfill };
