import express from "express";
import pricingDashboardController from "../controllers/pricingDashboardController.js";
import authMiddleware from "../middlewares/auth.js";

const router = express.Router();

// Main dashboard: poultry, egg products and exchange history, fish summary.
router.get(
  "/",
  authMiddleware,
  pricingDashboardController.getDashboard,
);

// Detailed poultry / manufactured / packed products.
router.get(
  "/products",
  authMiddleware,
  pricingDashboardController.getProducts,
);

// Detailed fish products.
// Loaded separately when opening the fish dashboard.
router.get(
  "/fish-products",
  authMiddleware,
  pricingDashboardController.getFishProducts,
);

export default router;