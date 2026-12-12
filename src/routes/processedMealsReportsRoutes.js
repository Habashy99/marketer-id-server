import express from "express";
import PizzaReportsController from "../controllers/processedMealsReportsController.js";
import authMiddleware from "../middlewares/auth.js";

const router = express.Router();
router.use(authMiddleware);
router.get("/", PizzaReportsController.getReport);
router.get("/export", PizzaReportsController.exportExcel);
export default router;
