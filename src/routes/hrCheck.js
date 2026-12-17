
import express from "express";
import HrCheckController from "../controllers/hrCheckController.js";
import authMiddleware from "../middlewares/auth.js";

const router = express.Router();

// حماية جميع مسارات فحص HR.
router.use(authMiddleware);

// POST /hr-check/check-national-id
router.post(
  "/check-national-id",
  HrCheckController.checkEmployee
);

export default router;
