import express from "express";
import sellingPricesController from "../controllers/sellingPricesController.js";
import authMiddleware from "../middlewares/auth.js";

const router = express.Router();
router.use(authMiddleware);
router.get("/categories", sellingPricesController.getCategories);

router.get("/products", sellingPricesController.getProducts);

router.get("/costs", sellingPricesController.getProductCosts);

router.get("/margins", sellingPricesController.getMargins);

router.post("/margins", sellingPricesController.createMargins);

router.put("/margins/:id", sellingPricesController.updateMargin);

router.delete("/margins/:id", sellingPricesController.deleteMargin);

router.get("/history", sellingPricesController.getMarginHistory);

export default router;
