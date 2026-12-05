import express from "express";
import { deductCredits, login, Logout, updateUserPayment } from "../controllers/auth.controller.js";
import { internalAuth } from "../middleware/internalAuth.js";

const router = express.Router();

/**
 * ============================================================================
 * AUTH SERVICE ROUTES
 * ============================================================================
 */
// Public authentication endpoints
router.post("/login", login);
router.post("/logout", Logout);

// Internal service-to-service endpoints (Protected via x-internal-secret)
router.post("/update-plan", internalAuth, updateUserPayment);
router.post("/deduct-credits", internalAuth, deductCredits);

export default router;
