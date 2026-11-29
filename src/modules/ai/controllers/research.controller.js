import aiFeedbackService from '../feedback/feedback.service.js';
import aiMemoryService from '../memory/memory.service.js';
import { APIError } from '../../../core/middleware/errorHandler.js';

/**
 * Research phase 2 endpoints: approval feedback and user control over memory.
 * Organization and user always come from the authenticated request, never
 * from the body.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST /ai/feedback
 * { subjectType, decision, subjectId?, original?, final?, customerId?, customerName?,
 *   traceId?, conversationId?, latencyMs?, metadata? }
 * Records a decision the client observed (most often a rejection or dismissal,
 * which never reaches the server otherwise).
 */
export const recordFeedback = async (req, res) => {
    const body = req.body || {};
    let stored;
    try {
        stored = await aiFeedbackService.record({
            ...body,
            organizationId: req.user.organizationId,
            userId: req.user.id
        });
    } catch (error) {
        // normalise() throws plain Errors for invalid input; DB errors carry a code.
        if (!error.code) throw new APIError(error.message || 'Invalid feedback event', 400);
        throw error;
    }
    res.status(201).json(stored);
};

/** GET /ai/memories — what Capita remembers about this business (and this user). */
export const listMemories = async (req, res) => {
    const memories = await aiMemoryService.list(req.user.organizationId, req.user.id, { limit: Number(req.query.limit) || 100 });
    res.json(memories);
};

/** DELETE /ai/memories/:id — forget one memory. */
export const deleteMemory = async (req, res) => {
    const { id } = req.params;
    if (!UUID.test(String(id || ''))) throw new APIError('Invalid memory id', 400);
    const visible = await aiMemoryService.list(req.user.organizationId, req.user.id, { limit: 500 });
    if (!visible.some((m) => m.id === id)) throw new APIError('Memory not found', 404);
    await aiMemoryService.forget(req.user.organizationId, id);
    res.json({ success: true, id });
};
