
import express from "express";
import multer from "multer";

import SupplierFactorsController from "../controllers/supplierFactors.js";
import authMiddleware from "../middlewares/auth.js";

const router = express.Router();

const allowedExtensions = [
    "jpg",
    "jpeg",
    "png",
    "webp",
    "pdf",
    "xls",
    "xlsx",
];

const upload = multer({
    storage: multer.memoryStorage(),

    limits: {
        fileSize: 20 * 1024 * 1024,
    },

    fileFilter: (req, file, callback) => {
        const extension = file.originalname
            .split(".")
            .pop()
            ?.toLowerCase();

        if (!allowedExtensions.includes(extension)) {
            return callback(
                new Error("نوع الملف غير مسموح"),
            );
        }

        callback(null, true);
    },
});

const uploadPeriodAttachment = (req, res, next) => {
    upload.single("file")(req, res, (error) => {
        if (!error) return next();

        return res.status(400).json({
            success: false,
            message:
                error.code === "LIMIT_FILE_SIZE"
                    ? "حجم الملف أكبر من 20 MB"
                    : error.message || "تعذر استقبال الملف",
        });
    });
};

/* -------------------------------------------------------------------------- */
/* Read                                                                       */
/* -------------------------------------------------------------------------- */

router.get(
    "/branches",
    authMiddleware,
    SupplierFactorsController.getBranches,
);

router.get(
    "/suppliers",
    authMiddleware,
    SupplierFactorsController.getSuppliers,
);

router.get(
    "/",
    authMiddleware,
    SupplierFactorsController.getData,
);

router.get(
    "/cost-register",
    authMiddleware,
    SupplierFactorsController.getCostRegister,
);

/* -------------------------------------------------------------------------- */
/* Periods                                                                    */
/* -------------------------------------------------------------------------- */

router.post(
    "/periods",
    authMiddleware,
    uploadPeriodAttachment,
    SupplierFactorsController.createPeriod,
);

/* -------------------------------------------------------------------------- */
/* Product Factors                                                            */
/* -------------------------------------------------------------------------- */

router.put(
    "/periods/:periodId/products",
    authMiddleware,
    SupplierFactorsController.saveProductFactors,
);

router.put(
    "/periods/:periodId/products/:productId/factor",
    authMiddleware,
    SupplierFactorsController.updateProductFactor,
);

/* -------------------------------------------------------------------------- */
/* Branch Overrides                                                           */
/* -------------------------------------------------------------------------- */

router.put(
    "/periods/:periodId/products/:productId/branches/:branchId",
    authMiddleware,
    SupplierFactorsController.saveBranchOverride,
);

router.delete(
    "/periods/:periodId/products/:productId/branches/:branchId",
    authMiddleware,
    SupplierFactorsController.resetBranchOverride,
);

/* -------------------------------------------------------------------------- */
/* Attachments                                                                */
/* -------------------------------------------------------------------------- */

router.get(
    "/attachments/:periodId",
    authMiddleware,
    SupplierFactorsController.downloadAttachment,
);

export default router;
