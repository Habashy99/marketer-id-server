import express from "express";
import processedMealsManagementReportsController from "../controllers/processedMealsReportsController.js";
import authMiddleware from "../middlewares/auth.js";

const router = express.Router();
router.use(authMiddleware);
router.get("/", processedMealsManagementReportsController.getReport);
router.get("/export", processedMealsManagementReportsController.exportExcel);
export default router;
