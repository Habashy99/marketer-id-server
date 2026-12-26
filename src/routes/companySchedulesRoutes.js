import express from "express";
import {
  listDepartments,
  createDepartment,
  updateDepartment,
  deleteDepartment,
  listDesigns,
  getDesign,
  createDesign,
  updateDesign,
  deleteDesign,
  exportDesignExcel,
} from "../controllers/companySchedulesController.js";

const router = express.Router();

router.get("/departments", listDepartments);
router.post("/departments", createDepartment);
router.put("/departments/:id", updateDepartment);
router.delete("/departments/:id", deleteDepartment);

router.get("/designs", listDesigns);
router.post("/designs", createDesign);
router.get("/designs/:id", getDesign);
router.put("/designs/:id", updateDesign);
router.delete("/designs/:id", deleteDesign);
router.get("/designs/:id/export", exportDesignExcel);

export default router;