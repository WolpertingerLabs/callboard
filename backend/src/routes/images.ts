import { Router, type Request, type RequestHandler, type Response } from "express";
import multer from "multer";
import { MULTIPART_FIELD_LIMITS, withUploadErrors } from "../utils/multipart-limits.js";
import { ImageStorageService, type StoredImage } from "../services/image-storage.js";
import { admitUpload, describeError, fsErrorCode, uploadStorage, type UploadedFile } from "../services/upload-quota.js";
import { markUploadsReferenced } from "../services/upload-retention.js";
import { chatFileService } from "../services/chat-file-service.js";
import { updateChatWithImages } from "../services/image-metadata.js";
import { parseChatMetadata } from "../utils/chat-metadata.js";
import { createLogger } from "../utils/logger.js";
import { setSandboxedContentHeaders } from "../utils/served-content.js";
import { MAX_FILE_ATTACHMENT_BYTES, MAX_IMAGE_ATTACHMENT_BYTES, isImageAttachmentType, maxAttachmentBytes } from "shared/types/index.js";

const log = createLogger("images");

export const imagesRouter = Router();

// Files stream to bounded temporary files, never into memory, and count
// against the per-request total and the store quota as they arrive (see
// services/upload-quota.ts). Any type is accepted: images are sent to the
// model as images, everything else as a file attachment (see
// shared/types/attachment.ts). fileSize is the ceiling for the larger,
// non-image limit; the per-type one is checked below.
const upload = multer({
  storage: uploadStorage,
  limits: {
    fileSize: MAX_FILE_ATTACHMENT_BYTES,
    files: 10, // Max 10 files per request
    ...MULTIPART_FIELD_LIMITS,
  },
});

const TOO_LARGE = `File too large; the limit is ${MAX_IMAGE_ATTACHMENT_BYTES / 1024 / 1024}MB per image and ${MAX_FILE_ATTACHMENT_BYTES / 1024 / 1024}MB per other file`;

const parseUploads = withUploadErrors(upload.array("images", 10), {
  tooLarge: TOO_LARGE,
  tooMany: { field: "images", message: "Too many files; at most 10 per upload" },
});

// multer only knows the larger ceiling. Images are held to theirs here, so an
// oversized one is the same 413 it always was rather than a 200 listing an
// error, and nothing in the request is stored: its temporary files go when the
// response closes (admitUpload).
const uploadImages: RequestHandler = (req, res, next) =>
  parseUploads(req, res, () => {
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    if (files.some((file) => file.size > maxAttachmentBytes(file.mimetype))) {
      res.status(413).json({ error: TOO_LARGE, code: "LIMIT_FILE_SIZE" });
      return;
    }
    next();
  });

/** Move each uploaded temporary file into the store. */
function storeUploads(req: Request, files: UploadedFile[]): { stored: StoredImage[]; errors: string[] } {
  const stored: StoredImage[] = [];
  const errors: string[] = [];
  for (const file of files) {
    const result = ImageStorageService.storeUpload(req, file);
    if (result.success && result.image) stored.push(result.image);
    else errors.push(result.error || "Unknown error");
  }
  return { stored, errors };
}

/**
 * Answer an upload that failed after its files were stored or refused: the
 * full error is logged, the client gets only its errno code (`details`), never
 * its message, which for an fs error carries absolute paths in the data
 * directory.
 */
function uploadFailed(res: Response, error: unknown): void {
  log.error(`Image upload error: ${describeError(error)}`);
  res.status(500).json({ error: "Failed to upload images", details: fsErrorCode(error) ?? "internal_error" });
}

/**
 * Upload images for a chat
 * POST /api/chats/:chatId/images
 */
// The params type is asserted, not inferred: TypeScript takes `P` from this
// annotation before it looks at the path, so it must match the route string by
// hand (a typo would still compile).
imagesRouter.post("/:chatId/images", admitUpload, uploadImages, async (req: Request<{ chatId: string }>, res) => {
  // #swagger.tags = ['Images']
  // #swagger.summary = 'Upload images for a chat'
  // #swagger.description = 'Upload up to 10 files for a chat: PNG, JPEG, GIF and WebP images (max 10MB each, sent to the model as images) or any other file (max 25MB each, inlined into the prompt when small text, otherwise referenced by its stored path). Uses multipart/form-data with field name "images".'
  /* #swagger.parameters['chatId'] = { in: 'path', required: true, type: 'string', description: 'Chat ID' } */
  /* #swagger.requestBody = {
    required: true,
    content: {
      "multipart/form-data": {
        schema: {
          type: "object",
          properties: {
            images: { type: "array", items: { type: "string", format: "binary" } }
          }
        }
      }
    }
  } */
  /* #swagger.responses[200] = { description: "Upload results with image metadata and any errors" } */
  /* #swagger.responses[400] = { description: "No images provided" } */
  const { chatId } = req.params;
  const files = req.files as UploadedFile[];

  if (!files || files.length === 0) {
    return res.status(400).json({ error: "No images provided" });
  }

  try {
    const { stored: uploadResults, errors } = storeUploads(req, files);

    // Store image metadata in chat metadata
    if (uploadResults.length > 0) {
      markUploadsReferenced(uploadResults.map((image) => image.id));
      await updateChatWithImages(chatId, uploadResults);
    }

    res.json({
      success: true,
      images: uploadResults,
      errors: errors.length > 0 ? errors : undefined,
    });
  } catch (error) {
    uploadFailed(res, error);
  }
});

/**
 * Upload images without associating them to a chat (e.g. for new chat creation).
 * POST /api/images/upload
 */
imagesRouter.post("/upload", admitUpload, uploadImages, async (req, res) => {
  // #swagger.tags = ['Images']
  // #swagger.summary = 'Upload images (no chat required)'
  // #swagger.description = 'Upload up to 10 files without associating them to a chat. Returns IDs that can be passed to /new/message as imageIds. Images (PNG, JPEG, GIF, WebP; max 10MB) are sent as images, any other file (max 25MB) as a file attachment. Uses multipart/form-data with field name "images".'
  /* #swagger.requestBody = {
    required: true,
    content: {
      "multipart/form-data": {
        schema: {
          type: "object",
          properties: {
            images: { type: "array", items: { type: "string", format: "binary" } }
          }
        }
      }
    }
  } */
  /* #swagger.responses[200] = { description: "Upload results with image metadata and any errors" } */
  /* #swagger.responses[400] = { description: "No images provided" } */
  const files = req.files as UploadedFile[];

  if (!files || files.length === 0) {
    return res.status(400).json({ error: "No images provided" });
  }

  try {
    const { stored: uploadResults, errors } = storeUploads(req, files);

    res.json({
      success: true,
      images: uploadResults,
      errors: errors.length > 0 ? errors : undefined,
    });
  } catch (error) {
    uploadFailed(res, error);
  }
});

/**
 * Get an image by ID
 * GET /api/images/:imageId
 */
imagesRouter.get("/:imageId", (req, res) => {
  // #swagger.tags = ['Images']
  // #swagger.summary = 'Get an image by ID'
  // #swagger.description = 'Retrieve an image file by its ID. Returns the raw image binary with appropriate Content-Type. Supports ETag-based caching.'
  /* #swagger.parameters['imageId'] = { in: 'path', required: true, type: 'string', description: 'Image ID' } */
  /* #swagger.responses[200] = { description: "Image binary" } */
  /* #swagger.responses[304] = { description: "Not modified (client has cached version)" } */
  /* #swagger.responses[404] = { description: "Image not found" } */
  const { imageId } = req.params;

  try {
    const result = ImageStorageService.getImage(imageId);

    if (!result) {
      return res.status(404).json({ error: "Image not found" });
    }

    const { buffer, image } = result;

    // Set appropriate headers
    res.setHeader("Content-Type", image.mimeType);
    res.setHeader("Content-Length", buffer.length);
    // Authenticated content: the browser may cache it, shared caches may not.
    res.setHeader("Cache-Control", "private, max-age=86400");
    res.setHeader("ETag", `"${image.sha256}"`);
    setSandboxedContentHeaders(res);
    // A file attachment is for saving, not viewing on the app origin.
    if (!isImageAttachmentType(image.mimeType)) {
      res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(image.originalName)}`);
    }

    // Check if client has cached version
    const clientETag = req.headers["if-none-match"];
    if (clientETag === `"${image.sha256}"`) {
      return res.status(304).end();
    }

    res.end(buffer);
  } catch (error) {
    log.error(`Image retrieval error: ${error}`);
    res.status(500).json({ error: "Failed to retrieve image" });
  }
});

/**
 * Delete an image by ID
 * DELETE /api/images/:imageId
 */
imagesRouter.delete("/:imageId", async (req, res) => {
  // #swagger.tags = ['Images']
  // #swagger.summary = 'Delete an image'
  // #swagger.description = 'Delete an image by ID from filesystem and remove references from all chat metadata.'
  /* #swagger.parameters['imageId'] = { in: 'path', required: true, type: 'string', description: 'Image ID' } */
  /* #swagger.responses[200] = { description: "Image deleted" } */
  /* #swagger.responses[404] = { description: "Image not found" } */
  const { imageId } = req.params;

  try {
    // Remove from file system
    const deleted = ImageStorageService.deleteImage(imageId);

    if (!deleted) {
      return res.status(404).json({ error: "Image not found" });
    }

    // Remove from all chat metadata (this is a simple approach)
    // In production, you'd want to track which chat owns which image
    await removeImageFromAllChats(imageId);

    res.json({ success: true });
  } catch (error) {
    log.error(`Image deletion error: ${error}`);
    res.status(500).json({ error: "Failed to delete image" });
  }
});

/**
 * Get all images for a chat
 * GET /api/chats/:chatId/images
 */
imagesRouter.get("/:chatId/images", (req, res) => {
  // #swagger.tags = ['Images']
  // #swagger.summary = 'Get all images for a chat'
  // #swagger.description = 'Returns all images associated with a chat, flattened from all message image records.'
  /* #swagger.parameters['chatId'] = { in: 'path', required: true, type: 'string', description: 'Chat ID' } */
  /* #swagger.responses[200] = { description: "Array of image metadata" } */
  /* #swagger.responses[404] = { description: "Chat not found" } */
  const { chatId } = req.params;

  try {
    const chat = chatFileService.getChat(chatId);

    if (!chat) {
      return res.status(404).json({ error: "Chat not found" });
    }

    const metadata = JSON.parse(chat.metadata || "{}");
    const images = metadata.images || {};

    // Flatten all images from all messages
    const allImages: StoredImage[] = [];
    for (const messageImages of Object.values(images)) {
      if (Array.isArray(messageImages)) {
        allImages.push(...messageImages);
      }
    }

    res.json({ images: allImages });
  } catch (error) {
    log.error(`Get chat images error: ${error}`);
    res.status(500).json({ error: "Failed to retrieve chat images" });
  }
});

/**
 * Remove an image from all chat metadata
 */
async function removeImageFromAllChats(imageId: string): Promise<void> {
  const chats = chatFileService.getAllChats();

  for (const chat of chats) {
    // Never throws: one unreadable record reads as `{}` (no images, so nothing
    // to remove and nothing written) instead of aborting the loop and leaving
    // every later chat still referencing the deleted image.
    const metadata = parseChatMetadata(chat.metadata);

    if (metadata.images) {
      let updated = false;

      // Remove the image from all messages
      for (const [messageId, messageImages] of Object.entries(metadata.images)) {
        if (Array.isArray(messageImages)) {
          const filtered = messageImages.filter((img: StoredImage) => img.id !== imageId);
          if (filtered.length !== messageImages.length) {
            if (filtered.length === 0) {
              delete metadata.images[messageId];
            } else {
              metadata.images[messageId] = filtered;
            }
            updated = true;
          }
        }
      }

      if (updated) {
        chatFileService.updateChat(chat.id, {
          metadata: JSON.stringify(metadata),
        });
      }
    }
  }
}
