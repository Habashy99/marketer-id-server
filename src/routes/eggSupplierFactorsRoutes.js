import express from "express";
import multer from "multer";
import EggSupplierFactorsController from "../controllers/eggSupplierFactorsController.js";
import authMiddleware from "../middlewares/auth.js";

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
});

router.use(authMiddleware);

router.get("/", EggSupplierFactorsController.getData);
router.get("/branches", EggSupplierFactorsController.getBranches);
router.get("/suppliers", EggSupplierFactorsController.getSuppliers);
router.get("/cost-register", EggSupplierFactorsController.getCostRegister);
router.post("/periods", upload.single("file"), EggSupplierFactorsController.createPeriod);
router.put("/periods/:periodId/products", EggSupplierFactorsController.saveProductFactors);
router.put("/periods/:periodId/products/:productId/factor", EggSupplierFactorsController.updateProductFactor);
router.put("/periods/:periodId/products/:productId/branches/:branchId", EggSupplierFactorsController.saveBranchOverride);
router.delete("/periods/:periodId/products/:productId/branches/:branchId", EggSupplierFactorsController.resetBranchOverride);
router.get("/attachments/:periodId", EggSupplierFactorsController.downloadAttachment);

export default router;
