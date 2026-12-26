const db = require('../config/connection');
const collection = require('../config/collections');
const { ObjectId } = require('mongodb');
const fs = require('fs');
const path = require('path');
const { deleteFromS3, extractPathFromUrl, uploadFileToS3 } = require('../config/s3-storage');
const { decorateChapter } = require('./image-url-helper');

const vdocipherHelper = require('./vdocipher-helper');

module.exports = {

    // =================================
    // ADD CLASS
    // =================================
    addClass: async (data, files) => {
        try {

            // files.thumbnailUrl is the Firebase URL (set by route after upload)
            // files.video[0] is the multer disk file for VdoCipher
            if (!data.thumbnailUrl) {
                throw new Error('Thumbnail is required');
            }

            if (!files?.video?.[0]) {
                throw new Error('Video is required');
            }

            if (!data.chapterId || !String(data.title || '').trim()) {
                throw new Error('Class title and chapter are required');
            }

            const targetCourse = await db.get()
                .collection(collection.COURSE_COLLECTION)
                .findOne({ "chapters.uniqueCode": data.chapterId });

            if (!targetCourse) {
                throw new Error('Chapter not found');
            }

            const thumbnail = data.thumbnailUrl;   // Firebase URL
            const videoFile = files.video[0];
            const videoPath = videoFile.path;
            const courseType = data.courseType || 'recording';
            const classObjectId = new ObjectId();
            const originalFilename = videoFile.originalname
                ? path.basename(String(videoFile.originalname)).slice(0, 200)
                : null;
            const videoSizeBytes = Number.isFinite(Number(videoFile.size)) && Number(videoFile.size) > 0
                ? Number(videoFile.size)
                : null;
            const videoMimeType = String(videoFile.mimetype || '').trim() || null;
            const ext = path.extname(videoFile.originalname || '') || '.mp4';

            let videoId = null;
            let videoUrl = null;
            let originalVideoUrl = null;
            let archivedOriginalKey = null;
            let videoSource = 'vdocipher';

            if (courseType === 'online') {
                // ─── ONLINE COURSE → Upload to Amazon S3 ───
                const destPath = `classes/videos/${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`;
                const mimeType = videoMimeType || 'video/mp4';

                videoUrl = await uploadFileToS3(videoPath, destPath, mimeType);
                originalVideoUrl = videoUrl;
                videoSource = 's3';

            } else {
                // ─── RECORDING COURSE → Upload to VdoCipher ───
                const uploadRes = await vdocipherHelper.uploadVideo(
                    videoPath,
                    data.title
                );

                if (!uploadRes.success) {
                    throw new Error(
                        uploadRes.error ||
                        'Video upload failed'
                    );
                }

                videoId = uploadRes.videoId;
                videoSource = 'vdocipher';

                // Optional future private S3 archival of VdoCipher uploads (STRICTLY OFF by default)
                if (String(process.env.ARCHIVE_VDOCIPHER_ORIGINALS_TO_S3 || '').toLowerCase() === 'true') {
                    const vaultKey = `vault/originals/${String(targetCourse._id)}/${String(classObjectId)}${ext}`;
                    archivedOriginalKey = await uploadFileToS3(
                        videoPath,
                        vaultKey,
                        videoMimeType || 'video/mp4'
                    );
                }
            }

            // remove temp uploaded video
            if (fs.existsSync(videoPath)) {
                try { fs.unlinkSync(videoPath); } catch (e) {}
            }

            const chapter = targetCourse.chapters.find(ch => ch.uniqueCode === data.chapterId);
            const classesCount = (chapter && chapter.classes) ? chapter.classes.length : 0;

            // Ensure duration is stored as number (seconds)
            let durationSeconds = Number(data.duration) || 0;

            const newClass = {
                _id: classObjectId,
                title: data.title,
                order: classesCount + 1,
                duration: durationSeconds,
                description: data.description,
                thumbnail,             // Firebase URL
                videoId,               // VdoCipher ID (null for online)
                videoUrl,              // S3 URL (null for recording)
                videoSource,           // 'vdocipher' or 's3'
                ...(originalVideoUrl ? { originalVideoUrl } : {}),
                ...(archivedOriginalKey ? { archivedOriginalKey } : {}),
                ...(originalFilename ? { originalFilename } : {}),
                ...(videoSizeBytes ? { videoSizeBytes } : {}),
                ...(videoMimeType ? { videoMimeType } : {}),
                createdAt: new Date(),
                exercises: []
            };

            const result = await db.get()
                .collection(collection.COURSE_COLLECTION)
                .updateOne(
                    {
                        "chapters.uniqueCode":
                            data.chapterId
                    },
                    {
                        $push: {
                            "chapters.$.classes":
                                newClass
                        }
                    }
                );

            if (!result.modifiedCount) {
                throw new Error('Chapter not found');
            }

            return {
                success: true
            };

        } catch (err) {
            console.error(
                'Add Class Error:',
                err.message
            );

            // If thumbnail was uploaded to Firebase but class save failed,
            // we keep the Firebase file (orphan cleanup can be done separately).
            // Delete temp video if it still exists
            if (files?.video?.[0]) {
                const tempVideo = files.video[0].path;
                if (fs.existsSync(tempVideo)) {
                    try { fs.unlinkSync(tempVideo); } catch (e) {}
                }
            }

            return {
                success: false,
                error: err.message
            };
        }
    },


    // =================================
    // DELETE CLASS
    // =================================
    deleteClass: async (chapterCode, classId) => {
        try {
            if (!ObjectId.isValid(classId)) return false;
            if (!chapterCode || typeof chapterCode !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(chapterCode.trim())) {
                return false;
            }

            const course = await db.get()
                .collection(collection.COURSE_COLLECTION)
                .findOne({
                    "chapters.uniqueCode":
                        chapterCode
                });

            if (!course) return false;

            let classData = null;

            course.chapters.forEach(
                (chapter) => {
                    if (
                        chapter.uniqueCode ===
                        chapterCode
                    ) {
                        classData =
                            chapter.classes?.find(
                                c =>
                                    String(c._id) ===
                                    String(classId)
                            );
                    }
                }
            );

            if (!classData) return false;

            // delete video and any retained/archived original files based on source
            if (classData.videoSource === 's3' && classData.videoUrl) {
                try {
                    const storagePath = extractPathFromUrl(classData.videoUrl);
                    if (storagePath) await deleteFromS3(storagePath);
                } catch (e) {
                    console.warn('⚠️ Could not delete class video from S3:', e.message);
                }
            } else if (classData.videoId) {
                await vdocipherHelper.deleteVideo(
                    classData.videoId
                );
            }

            if (classData.originalVideoUrl && classData.originalVideoUrl !== classData.videoUrl) {
                try {
                    const origPath = extractPathFromUrl(classData.originalVideoUrl);
                    if (origPath) await deleteFromS3(origPath);
                } catch (e) {
                    console.warn('⚠️ Could not delete original class video from S3:', e.message);
                }
            }

            if (classData.archivedOriginalKey) {
                try {
                    const vaultPath = extractPathFromUrl(classData.archivedOriginalKey);
                    if (vaultPath) await deleteFromS3(vaultPath);
                } catch (e) {
                    console.warn('⚠️ Could not delete archived original video from S3:', e.message);
                }
            }

            // delete thumbnail from Firebase
            // (Disabled by request: don't delete the cover image when deleting a class)
            // if (classData.thumbnail) {
            //     try {
            //         const storagePath = extractPathFromUrl(classData.thumbnail);
            //         if (storagePath) await deleteFromS3(storagePath);
            //     } catch (e) {
            //         console.warn('⚠️ Could not delete class thumbnail from Firebase:', e.message);
            //     }
            // }

            // delete exercises from S3
            if (classData.exercises && Array.isArray(classData.exercises)) {
                for (const exercise of classData.exercises) {
                    if (exercise.file) {
                        try {
                            const storagePath = extractPathFromUrl(exercise.file);
                            if (storagePath) await deleteFromS3(storagePath);
                        } catch (e) {
                            console.warn('⚠️ Could not delete exercise file from S3:', e.message);
                        }
                    }
                }
            }

            // remove from DB
            await db.get()
                .collection(collection.COURSE_COLLECTION)
                .updateOne(
                    {
                        "chapters.uniqueCode":
                            chapterCode
                    },
                    {
                        $pull: {
                            "chapters.$.classes": {
                                _id: new ObjectId(classId)
                            }
                        }
                    }
                );

            return true;

        } catch (err) {
            console.error(
                'Delete Class Error:',
                err.message
            );

            return false;
        }
    },


    // =================================
    // GET CHAPTER CLASSES
    // =================================
    getChapterClasses: async (chapterCode) => {
        try {

            const course = await db.get()
                .collection(collection.COURSE_COLLECTION)
                .findOne({
                    "chapters.uniqueCode":
                        chapterCode
                });

            if (!course) return null;

            const chapter =
                course.chapters.find(
                    ch =>
                        ch.uniqueCode ===
                        chapterCode
                );

            if (!chapter) return null;

            if (!chapter.classes) {
                chapter.classes = [];
            }

            chapter.classes.sort(
                (a, b) =>
                    (a.order || 0) -
                    (b.order || 0)
            );

            return decorateChapter(chapter);

        } catch (err) {
            console.error(
                'getChapterClasses Error:',
                err.message
            );

            return null;
        }
    },
    updateClassesOrder: async (chapterCode, classIds) => {
        try {
            const course = await db.get().collection(collection.COURSE_COLLECTION).findOne({
                'chapters.uniqueCode': chapterCode
            });
            if (!course) throw new Error('Chapter not found');

            const chapterIdx = course.chapters.findIndex(ch => ch.uniqueCode === chapterCode);
            if (chapterIdx === -1) throw new Error('Chapter not found');

            const chapter = course.chapters[chapterIdx];
            const classMap = {};
            (chapter.classes || []).forEach(cl => {
                classMap[String(cl._id)] = cl;
            });

            const newClasses = [];
            classIds.forEach((id, idx) => {
                if (classMap[id]) {
                    const cl = classMap[id];
                    cl.order = idx + 1;
                    newClasses.push(cl);
                }
            });

            // fallback for missing classes
            (chapter.classes || []).forEach(cl => {
                if (!classIds.includes(String(cl._id))) {
                    cl.order = newClasses.length + 1;
                    newClasses.push(cl);
                }
            });

            const updatePath = `chapters.${chapterIdx}.classes`;
            await db.get().collection(collection.COURSE_COLLECTION).updateOne(
                { _id: course._id },
                { $set: { [updatePath]: newClasses } }
            );
            return true;
        } catch (err) {
            console.error('updateClassesOrder Error:', err.message);
            throw err;
        }
    },

    getClass: async (chapterCode, classId) => {
        try {
            const course = await db.get()
                .collection(collection.COURSE_COLLECTION)
                .findOne({ "chapters.uniqueCode": chapterCode });

            if (!course) return null;

            const chapter = course.chapters.find(ch => ch.uniqueCode === chapterCode);
            if (!chapter) return null;

            const classData = (chapter.classes || []).find(c => String(c._id) === String(classId));
            if (!classData) return null;

            const { decorateClass } = require('./image-url-helper');
            return await decorateClass(classData);
        } catch (err) {
            console.error('getClass error:', err);
            return null;
        }
    },

    updateClass: async (chapterCode, classId, data, files) => {
        try {
            if (!String(data.title || '').trim()) {
                throw new Error('Class title is required');
            }

            const course = await db.get()
                .collection(collection.COURSE_COLLECTION)
                .findOne({ "chapters.uniqueCode": chapterCode });

            if (!course) throw new Error('Course not found');

            const chapterIdx = course.chapters.findIndex(ch => ch.uniqueCode === chapterCode);
            if (chapterIdx === -1) throw new Error('Chapter not found');

            const chapter = course.chapters[chapterIdx];
            const classIdx = (chapter.classes || []).findIndex(c => String(c._id) === String(classId));
            if (classIdx === -1) throw new Error('Class not found');

            const existingClass = chapter.classes[classIdx];
            const courseType = data.courseType || course.type || 'recording';

            let newThumbnail = data.thumbnailUrl || existingClass.thumbnail;
            
            // Video update logic if provided
            if (files?.video?.[0]) {
                const videoFile = files.video[0];
                const videoPath = videoFile.path;
                const previousVideoUrl = existingClass.videoUrl;
                const previousOriginalVideoUrl = existingClass.originalVideoUrl;
                const previousArchivedOriginalKey = existingClass.archivedOriginalKey;
                const previousVideoId = existingClass.videoId;
                const previousVideoSource = existingClass.videoSource;

                const originalFilename = videoFile.originalname
                    ? path.basename(String(videoFile.originalname)).slice(0, 200)
                    : null;
                const videoSizeBytes = Number.isFinite(Number(videoFile.size)) && Number(videoFile.size) > 0
                    ? Number(videoFile.size)
                    : null;
                const videoMimeType = String(videoFile.mimetype || '').trim() || null;
                const videoExt = path.extname(videoFile.originalname || '') || '.mp4';

                if (courseType === 'online') {
                    // Upload to S3
                    const videoDest = `class-videos/${new ObjectId().toString()}${videoExt}`;
                    const uploadedKey = await uploadFileToS3(videoPath, videoDest, videoMimeType || videoFile.mimetype);
                    existingClass.videoUrl = uploadedKey;
                    existingClass.originalVideoUrl = uploadedKey;
                    existingClass.archivedOriginalKey = null;
                    existingClass.videoId = null;
                    existingClass.videoSource = 's3';
                } else {
                    // Upload to Vdocipher
                    const vdoResponse = await vdocipherHelper.uploadVideo(videoPath, data.title);
                    if (!vdoResponse || !vdoResponse.success || !vdoResponse.videoId) {
                        throw new Error(vdoResponse?.error || 'VdoCipher upload failed');
                    }
                    existingClass.videoId = vdoResponse.videoId;
                    existingClass.videoUrl = null;
                    existingClass.originalVideoUrl = null;
                    existingClass.videoSource = 'vdocipher';

                    if (String(process.env.ARCHIVE_VDOCIPHER_ORIGINALS_TO_S3 || '').toLowerCase() === 'true') {
                        const vaultKey = `vault/originals/${String(course._id)}/${String(existingClass._id)}${videoExt}`;
                        existingClass.archivedOriginalKey = await uploadFileToS3(
                            videoPath,
                            vaultKey,
                            videoMimeType || 'video/mp4'
                        );
                    } else {
                        existingClass.archivedOriginalKey = null;
                    }
                }

                if (originalFilename) existingClass.originalFilename = originalFilename;
                if (videoSizeBytes) existingClass.videoSizeBytes = videoSizeBytes;
                if (videoMimeType) existingClass.videoMimeType = videoMimeType;

                if (fs.existsSync(videoPath)) fs.unlinkSync(videoPath);

                // Clean up replaced previous media references to avoid orphaned S3/VdoCipher assets
                if (previousVideoSource === 's3' && previousVideoUrl && previousVideoUrl !== existingClass.videoUrl) {
                    const prevKey = extractPathFromUrl(previousVideoUrl);
                    if (prevKey) await deleteFromS3(prevKey).catch(() => {});
                } else if (previousVideoId && previousVideoId !== existingClass.videoId) {
                    await vdocipherHelper.deleteVideo(previousVideoId).catch(() => {});
                }
                if (previousOriginalVideoUrl && previousOriginalVideoUrl !== previousVideoUrl && previousOriginalVideoUrl !== existingClass.originalVideoUrl) {
                    const prevOrigKey = extractPathFromUrl(previousOriginalVideoUrl);
                    if (prevOrigKey) await deleteFromS3(prevOrigKey).catch(() => {});
                }
                if (previousArchivedOriginalKey && previousArchivedOriginalKey !== existingClass.archivedOriginalKey) {
                    const prevVaultKey = extractPathFromUrl(previousArchivedOriginalKey);
                    if (prevVaultKey) await deleteFromS3(prevVaultKey).catch(() => {});
                }
            }
            
            existingClass.title = data.title;
            existingClass.description = data.description;
            existingClass.thumbnail = newThumbnail;

            const updatePath = `chapters.${chapterIdx}.classes.${classIdx}`;
            
            await db.get().collection(collection.COURSE_COLLECTION).updateOne(
                { _id: course._id },
                { $set: { [updatePath]: existingClass } }
            );

            return true;
        } catch (err) {
            console.error('updateClass Error:', err.message);
            throw err;
        }
    }
};
