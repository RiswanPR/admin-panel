'use strict';

const archiver = require('archiver');
const path = require('path');
const db = require('../config/connection');
const collection = require('../config/collections');
const { ObjectId } = require('mongodb');
const { getS3ObjectStream, headS3Object } = require('../config/s3-storage');
const vdocipherHelper = require('./vdocipher-helper');
const downloadSourceHelper = require('./download-source-helper');

const sanitizeName = (name) => downloadSourceHelper.sanitizeZipSegment(name, 'Untitled');

const getExtFromKey = (key, fallback = '') => downloadSourceHelper.getExtFromStorageRef(key, fallback);

/**
 * Append a readable stream to the archive sequentially with strict error/abort handling.
 */
const appendStreamFile = (archive, stream, archivePath, { store = false, activeStreams, onAbort } = {}) => {
  return new Promise((resolve) => {
    let settled = false;
    let streamFinished = false;
    if (activeStreams && stream) activeStreams.add(stream);

    const cleanupListeners = () => {
      if (activeStreams && stream) activeStreams.delete(stream);
      archive.removeListener('entry', onEntry);
      archive.removeListener('error', onArchiveError);
      stream?.removeListener?.('error', onStreamError);
      stream?.removeListener?.('end', onStreamEnd);
    };

    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (!ok) {
        cleanupListeners();
      }
      resolve(ok);
    };

    const onStreamEnd = () => {
      streamFinished = true;
      cleanupListeners();
    };
    const onEntry = (entry) => {
      if (entry.name === archivePath) {
        finish(true);
      }
    };
    const onArchiveError = (err) => {
      console.warn(`⚠️ Backup: error writing entry "${archivePath}":`, err.message);
      if (typeof onAbort === 'function') onAbort();
      finish(false);
    };
    const onStreamError = (err) => {
      console.warn(`⚠️ Backup: source stream failed for "${archivePath}":`, err.message);
      try { stream.destroy(); } catch {}
      if (!streamFinished) {
        try { archive.abort(); } catch {}
        if (typeof onAbort === 'function') onAbort();
      }
      finish(false);
    };

    archive.on('entry', onEntry);
    archive.on('error', onArchiveError);
    if (stream && typeof stream.on === 'function') {
      stream.on('error', onStreamError);
      stream.once('end', onStreamEnd);
    }
    archive.append(stream, { name: archivePath, store: Boolean(store) });
  });
};

const appendS3File = async (archive, s3Key, archivePath, options = {}) => {
  if (!s3Key) return false;
  try {
    const result = await getS3ObjectStream(s3Key);
    if (!result || !result.stream) return false;
    return await appendStreamFile(archive, result.stream, archivePath, options);
  } catch (err) {
    console.warn(`⚠️ Backup: could not stream S3 file "${s3Key}":`, err.message);
    return false;
  }
};

/**
 * Stream a course backup as a ZIP directly to the Express response.
 * Uses ZIP64, HLS-safe original source resolution, and upstream stream abort on client disconnect.
 *
 * @param {string} courseId - MongoDB ObjectId string
 * @param {import('express').Response} res - Express response
 * @returns {Promise<{aborted: boolean, filesIncluded: number, unavailableFiles: number}>}
 */
const downloadCourseBackup = async (courseId, res) => {
  const course = await db.get()
    .collection(collection.COURSE_COLLECTION)
    .findOne({ _id: new ObjectId(courseId) });

  if (!course) {
    throw new Error('Course not found');
  }

  const courseName = sanitizeName(course.name);
  const zipFileName = `${courseName}-backup.zip`;

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${encodeURIComponent(zipFileName)}"`
  );

  const archive = archiver('zip', { zlib: { level: 1 }, forceZip64: true });
  const activeStreams = new Set();
  let clientAborted = false;

  const abortActiveStreams = () => {
    clientAborted = true;
    for (const s of activeStreams) {
      try { s.destroy(); } catch {}
    }
    activeStreams.clear();
    try { archive.abort(); } catch {}
  };

  const onResClose = () => {
    if (!res.writableEnded) {
      abortActiveStreams();
    }
  };
  res.on('close', onResClose);

  archive.on('error', (err) => {
    console.error('❌ Archive error:', err.message);
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: 'Backup failed' });
    }
  });

  archive.on('warning', (err) => {
    console.warn('⚠️ Archive warning:', err.message);
  });

  archive.pipe(res);

  let totalClasses = 0;
  let totalExercises = 0;
  let totalFiles = 0;
  const unavailableAssets = [];

  try {
    if (course.image && !clientAborted) {
      const ext = getExtFromKey(course.image, '.jpg');
      const ok = await appendS3File(archive, course.image, `${courseName}/course-image${ext}`, { activeStreams, onAbort: abortActiveStreams });
      if (ok) totalFiles++;
    }

    const chapters = [...(course.chapters || [])].sort((a, b) => (a.order || 0) - (b.order || 0));
    const chapterSeen = new Set();

    for (let chIdx = 0; chIdx < chapters.length && !clientAborted; chIdx++) {
      const chapter = chapters[chIdx];
      const chapterBase = `${String(chIdx + 1).padStart(2, '0')} - ${sanitizeName(chapter.title || chapter.name)}`;
      const chapterFolder = downloadSourceHelper.dedupeEntryName(chapterSeen, chapterBase);
      const chapterPath = `${courseName}/${chapterFolder}`;

      if (chapter.imageName && !clientAborted) {
        const ext = getExtFromKey(chapter.imageName, '.jpg');
        const ok = await appendS3File(archive, chapter.imageName, `${chapterPath}/chapter-image${ext}`, { activeStreams, onAbort: abortActiveStreams });
        if (ok) totalFiles++;
      }

      const classes = [...(chapter.classes || [])].sort((a, b) => (a.order || 0) - (b.order || 0));
      const classSeen = new Set();

      for (let clIdx = 0; clIdx < classes.length && !clientAborted; clIdx++) {
        const classData = classes[clIdx];
        const classBase = `${String(clIdx + 1).padStart(2, '0')} - ${sanitizeName(classData.title)}`;
        const classFolder = downloadSourceHelper.dedupeEntryName(classSeen, classBase);
        const classPath = `${chapterPath}/${classFolder}`;
        totalClasses++;

        if (classData.thumbnail && !clientAborted) {
          const ext = getExtFromKey(classData.thumbnail, '.jpg');
          const ok = await appendS3File(archive, classData.thumbnail, `${classPath}/thumbnail${ext}`, { activeStreams, onAbort: abortActiveStreams });
          if (ok) totalFiles++;
        }

        // Resolve original video cleanly using download-source-helper (never packages .m3u8 manifests)
        if (!clientAborted) {
          const resolvedVideo = await downloadSourceHelper.resolveClassVideoSource(classData, {
            courseType: course.type || 'recording',
            probeProvider: true,
            headFn: headS3Object,
            vdoHelper: vdocipherHelper,
          });

          if (resolvedVideo.eligible && resolvedVideo.storageKey) {
            const ok = await appendS3File(
              archive,
              resolvedVideo.storageKey,
              `${classPath}/video${resolvedVideo.ext || '.mp4'}`,
              { store: true, activeStreams, onAbort: abortActiveStreams }
            );
            if (ok) totalFiles++;
            else unavailableAssets.push({ classId: String(classData._id), title: classData.title, reason: 'S3_STREAM_FAILED' });
          } else if (resolvedVideo.eligible && resolvedVideo.provider === 'vdocipher' && resolvedVideo.videoId) {
            const vdoStream = await vdocipherHelper.getVideoDownloadStream(resolvedVideo.videoId);
            if (vdoStream && vdoStream.stream) {
              const ok = await appendStreamFile(
                archive,
                vdoStream.stream,
                `${classPath}/video${resolvedVideo.ext || '.mp4'}`,
                { store: true, activeStreams, onAbort: abortActiveStreams }
              );
              if (ok) totalFiles++;
              else unavailableAssets.push({ classId: String(classData._id), title: classData.title, reason: 'PROVIDER_STREAM_FAILED' });
            } else {
              unavailableAssets.push({ classId: String(classData._id), title: classData.title, reason: 'DRM_PROTECTED_NO_DOWNLOADABLE_ORIGINAL' });
            }
          } else {
            unavailableAssets.push({
              classId: String(classData._id),
              title: classData.title,
              reason: resolvedVideo.reason || 'UNAVAILABLE',
            });
            const metaJson = JSON.stringify({
              source: classData.videoSource || 'unknown',
              videoId: classData.videoId || null,
              title: classData.title,
              videoDownloaded: false,
              reason: resolvedVideo.reason || 'UNAVAILABLE',
              note: resolvedVideo.provider === 'vdocipher'
                ? 'This video is DRM-protected on VdoCipher and could not be exported programmatically.'
                : 'Original source video could not be resolved for download.',
            }, null, 2);
            archive.append(metaJson, { name: `${classPath}/video-info.json` });
          }
        }

        const exercises = [...(classData.exercises || [])].sort((a, b) => (a.order || 0) - (b.order || 0));
        const exSeen = new Set();
        for (const exercise of exercises) {
          if (clientAborted) break;
          totalExercises++;
          if (exercise.file) {
            const ext = getExtFromKey(exercise.file, '.pdf');
            const exFileName = downloadSourceHelper.dedupeEntryName(exSeen, sanitizeName(exercise.title), ext);
            const isCompressed = ext === '.zip';
            const ok = await appendS3File(archive, exercise.file, `${classPath}/exercises/${exFileName}`, {
              store: isCompressed,
              activeStreams,
              onAbort: abortActiveStreams,
            });
            if (ok) totalFiles++;
          }
        }
      }
    }

    if (!clientAborted) {
      const manifest = {
        backupVersion: '2.0',
        generatedAt: new Date().toISOString(),
        course: {
          id: String(course._id),
          name: course.name,
          type: course.type,
          accessType: course.accessType,
          fees: course.Total_Fees,
          description: course.description,
        },
        stats: {
          chapters: chapters.length,
          classes: totalClasses,
          exercises: totalExercises,
          filesIncluded: totalFiles,
          unavailableVideos: unavailableAssets.length,
        },
        unavailableAssets,
      };

      archive.append(JSON.stringify(manifest, null, 2), {
        name: `${courseName}/manifest.json`,
      });

      await archive.finalize();
    }

    return {
      aborted: clientAborted,
      filesIncluded: totalFiles,
      unavailableFiles: unavailableAssets.length,
    };
  } finally {
    res.removeListener('close', onResClose);
  }
};

module.exports = {
  downloadCourseBackup,
};
