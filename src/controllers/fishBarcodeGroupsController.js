
import {
    retailPoolPromise,
    sql,
} from "../config/db.js";

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const cleanText = (value) => String(value ?? "").trim();

const getEnteredByCode = (req) => {
    const user = req.user ?? req.auth ?? {};

    return cleanText(
        user.code ??
        user.userCode ??
        user.employeeCode ??
        user.enteredByCode ??
        user.username ??
        user.userName ??
        req.userCode ??
        ""
    );
};

const getItemean = (req) => cleanText(req.params.itemean);

const isValidItemean = (itemean) => /^\d{1,13}$/.test(itemean);

/* -------------------------------------------------------------------------- */
/* Get open Retail barcodes                                                   */
/* -------------------------------------------------------------------------- */

const getOpenBarcodes = async (itemean) => {
    const pool = await retailPoolPromise;

    const result = await pool.request()
        .input("itemean", sql.VarChar(13), itemean)
        .query(`
            SELECT
                LTRIM(RTRIM(iu.itemean)) AS Iteamean,
                LTRIM(RTRIM(iu.barcode)) AS Barcode,

                i.a_name AS ItemName,

                iu.unit AS Unit,
                iu.flavour AS Flavour,

                iu.entry_date AS BarcodeEntryDate,
                iu.transdate AS LastTransactionDate,

                iu.costprice AS CostPrice,
                iu.retailprice AS RetailPrice,

                iu.transid AS TransId

            FROM dbo.sys_item_units AS iu

            LEFT JOIN dbo.sys_item AS i
                ON LTRIM(RTRIM(i.itemean)) =
                   LTRIM(RTRIM(iu.itemean))

            INNER JOIN dbo.sys_item_flags AS f
                ON LTRIM(RTRIM(f.itemean)) =
                   LTRIM(RTRIM(iu.itemean))
                AND f.unit = iu.unit
                AND LTRIM(RTRIM(f.barcode)) =
                    LTRIM(RTRIM(iu.barcode))

            WHERE LTRIM(RTRIM(iu.itemean)) = @itemean
                AND NULLIF(LTRIM(RTRIM(iu.barcode)), '') IS NOT NULL
                AND (iu.transid IS NULL OR iu.transid <> 9)
                AND f.f27 = 0

            ORDER BY
                CASE
                    WHEN iu.transdate IS NULL THEN 0
                    ELSE 1
                END,
                iu.transdate ASC,
                LTRIM(RTRIM(iu.barcode)) ASC;
        `);

    return result.recordset ?? [];
};

/* -------------------------------------------------------------------------- */
/* Get product name from Retail                                               */
/* -------------------------------------------------------------------------- */

const getProduct = async (itemean) => {
    const pool = await retailPoolPromise;

    const result = await pool.request()
        .input("itemean", sql.VarChar(13), itemean)
        .query(`
            SELECT TOP (1)
                LTRIM(RTRIM(i.itemean)) AS Iteamean,
                i.a_name AS ItemName
            FROM dbo.sys_item AS i
            WHERE LTRIM(RTRIM(i.itemean)) = @itemean;
        `);

    return result.recordset?.[0] ?? null;
};

/* -------------------------------------------------------------------------- */
/* GET /                                                                      */
/* Get ALL saved full / fillet mappings with Retail product details           */
/* -------------------------------------------------------------------------- */

const getAllGroups = async (req, res) => {
    try {
        const pool = await retailPoolPromise;

        const result = await pool.request().query(`
            SELECT
                g.Id AS GroupId,
                g.Iteamean,
                g.FullBarcode,
                g.EnteredByCode,
                g.CreatedAt,

                fullItem.Barcode AS FullItemBarcode,
                fullItem.ItemName AS FullItemName,
                fullItem.Flavour AS FullItemFlavour,
                fullItem.Unit AS FullItemUnit,
                fullItem.CostPrice AS FullItemCostPrice,
                fullItem.RetailPrice AS FullItemRetailPrice,

                i.Id AS GroupItemId,
                i.FilletBarcode,

                filletItem.Barcode AS FilletItemBarcode,
                filletItem.ItemName AS FilletItemName,
                filletItem.Flavour AS FilletItemFlavour,
                filletItem.Unit AS FilletItemUnit,
                filletItem.CostPrice AS FilletItemCostPrice,
                filletItem.RetailPrice AS FilletItemRetailPrice

            FROM dbo.FishBarcodeGroups AS g

            LEFT JOIN dbo.FishBarcodeGroupItems AS i
                ON i.GroupId = g.Id

            /* بيانات الصنف الكامل من Retail */
            OUTER APPLY (
                SELECT TOP (1)
                    LTRIM(RTRIM(iu.barcode)) AS Barcode,
                    si.a_name AS ItemName,
                    iu.flavour AS Flavour,
                    iu.unit AS Unit,
                    iu.costprice AS CostPrice,
                    iu.retailprice AS RetailPrice

                FROM dbo.sys_item_units AS iu

                LEFT JOIN dbo.sys_item AS si
                    ON LTRIM(RTRIM(si.itemean)) =
                       LTRIM(RTRIM(iu.itemean))

                WHERE LTRIM(RTRIM(iu.itemean)) =
                      LTRIM(RTRIM(g.Iteamean))

                    AND LTRIM(RTRIM(iu.barcode)) =
                        LTRIM(RTRIM(g.FullBarcode))

                    AND (iu.transid IS NULL OR iu.transid <> 9)

                    AND EXISTS (
                        SELECT 1
                        FROM dbo.sys_item_flags AS f
                        WHERE LTRIM(RTRIM(f.itemean)) =
                              LTRIM(RTRIM(iu.itemean))
                            AND f.unit = iu.unit
                            AND LTRIM(RTRIM(f.barcode)) =
                                LTRIM(RTRIM(iu.barcode))
                            AND f.f27 = 0
                    )

                ORDER BY
                    CASE
                        WHEN iu.transdate IS NULL THEN 0
                        ELSE 1
                    END,
                    iu.transdate ASC
            ) AS fullItem

            /* بيانات صنف الجزل من Retail */
            OUTER APPLY (
                SELECT TOP (1)
                    LTRIM(RTRIM(iu.barcode)) AS Barcode,
                    si.a_name AS ItemName,
                    iu.flavour AS Flavour,
                    iu.unit AS Unit,
                    iu.costprice AS CostPrice,
                    iu.retailprice AS RetailPrice

                FROM dbo.sys_item_units AS iu

                LEFT JOIN dbo.sys_item AS si
                    ON LTRIM(RTRIM(si.itemean)) =
                       LTRIM(RTRIM(iu.itemean))

                WHERE LTRIM(RTRIM(iu.itemean)) =
                      LTRIM(RTRIM(g.Iteamean))

                    AND LTRIM(RTRIM(iu.barcode)) =
                        LTRIM(RTRIM(i.FilletBarcode))

                    AND (iu.transid IS NULL OR iu.transid <> 9)

                    AND EXISTS (
                        SELECT 1
                        FROM dbo.sys_item_flags AS f
                        WHERE LTRIM(RTRIM(f.itemean)) =
                              LTRIM(RTRIM(iu.itemean))
                            AND f.unit = iu.unit
                            AND LTRIM(RTRIM(f.barcode)) =
                                LTRIM(RTRIM(iu.barcode))
                            AND f.f27 = 0
                    )

                ORDER BY
                    CASE
                        WHEN iu.transdate IS NULL THEN 0
                        ELSE 1
                    END,
                    iu.transdate ASC
            ) AS filletItem

            ORDER BY
                g.Id,
                i.Id;
        `);

        const groupsMap = new Map();

        for (const row of result.recordset ?? []) {
            if (!groupsMap.has(row.GroupId)) {
                groupsMap.set(row.GroupId, {
                    id: row.GroupId,
                    itemean: cleanText(row.Iteamean),
                    fullBarcode: cleanText(row.FullBarcode),
                    enteredByCode: row.EnteredByCode,
                    createdAt: row.CreatedAt,

                    fullItem: row.FullItemBarcode
                        ? {
                            Barcode: cleanText(row.FullItemBarcode),
                            ProductName: row.FullItemName ?? "",
                            Flavour: row.FullItemFlavour ?? "",
                            Unit: row.FullItemUnit ?? "",
                            CostPrice: row.FullItemCostPrice,
                            RetailPrice: row.FullItemRetailPrice,
                        }
                        : null,

                    filletBarcodes: [],
                });
            }

            if (row.FilletBarcode) {
                groupsMap.get(row.GroupId).filletBarcodes.push({
                    Barcode: cleanText(row.FilletBarcode),
                    ProductName: row.FilletItemName ?? "",
                    Flavour: row.FilletItemFlavour ?? "",
                    Unit: row.FilletItemUnit ?? "",
                    CostPrice: row.FilletItemCostPrice,
                    RetailPrice: row.FilletItemRetailPrice,
                });
            }
        }

        return res.json({
            success: true,
            groups: Array.from(groupsMap.values()),
            groupsCount: groupsMap.size,
        });
    } catch (error) {
        console.error("Fish barcode groups get all error:", error);

        return res.status(500).json({
            success: false,
            message: "حدث خطأ أثناء تحميل جميع روابط السمك الكامل والجزل.",
            error: error.message,
        });
    }
};

/* -------------------------------------------------------------------------- */
/* GET /:itemean/selection                                                    */
/* Get all Retail barcodes available for grouping                             */
/* -------------------------------------------------------------------------- */

const getSelection = async (req, res) => {
    try {
        const itemean = getItemean(req);

        if (!isValidItemean(itemean)) {
            return res.status(400).json({
                success: false,
                message: "رقم الكارتة غير صحيح.",
            });
        }

        const barcodes = await getOpenBarcodes(itemean);

        if (!barcodes.length) {
            return res.status(404).json({
                success: false,
                message: "لا توجد باركودات مفتوحة للبيع لهذه الكارتة.",
                itemean,
                barcodes: [],
            });
        }

        const product = await getProduct(itemean);

        return res.json({
            success: true,
            itemean,
            itemName: product?.ItemName ?? "",
            barcodes,
        });
    } catch (error) {
        console.error("Fish barcode groups selection error:", error);

        return res.status(500).json({
            success: false,
            message: "حدث خطأ أثناء تحميل باركودات الكارتة.",
            error: error.message,
        });
    }
};

/* -------------------------------------------------------------------------- */
/* GET /:itemean                                                              */
/* Get saved full / fillet mappings for one card                              */
/* -------------------------------------------------------------------------- */

const getGroups = async (req, res) => {
    try {
        const itemean = getItemean(req);

        if (!isValidItemean(itemean)) {
            return res.status(400).json({
                success: false,
                message: "رقم الكارتة غير صحيح.",
            });
        }

        const pool = await retailPoolPromise;

        const result = await pool.request()
            .input("itemean", sql.VarChar(13), itemean)
            .query(`
                SELECT
                    g.Id AS GroupId,
                    g.Iteamean,
                    g.FullBarcode,
                    g.EnteredByCode,
                    g.CreatedAt,
                    i.Id AS GroupItemId,
                    i.FilletBarcode,
                    i.CreatedAt AS ItemCreatedAt
                FROM dbo.FishBarcodeGroups AS g
                LEFT JOIN dbo.FishBarcodeGroupItems AS i
                    ON i.GroupId = g.Id
                WHERE g.Iteamean = @itemean
                ORDER BY
                    g.Id,
                    i.Id;
            `);

        const groupsMap = new Map();

        for (const row of result.recordset ?? []) {
            if (!groupsMap.has(row.GroupId)) {
                groupsMap.set(row.GroupId, {
                    id: row.GroupId,
                    itemean: row.Iteamean,
                    fullBarcode: row.FullBarcode,
                    enteredByCode: row.EnteredByCode,
                    createdAt: row.CreatedAt,
                    filletBarcodes: [],
                });
            }

            if (row.FilletBarcode) {
                groupsMap.get(row.GroupId).filletBarcodes.push(
                    row.FilletBarcode
                );
            }
        }

        return res.json({
            success: true,
            itemean,
            groups: Array.from(groupsMap.values()),
        });
    } catch (error) {
        console.error("Fish barcode groups get error:", error);

        return res.status(500).json({
            success: false,
            message: "حدث خطأ أثناء تحميل روابط السمك الكامل والجزل.",
            error: error.message,
        });
    }
};

/* -------------------------------------------------------------------------- */
/* POST /:itemean                                                             */
/* Replace all mappings for this card                                         */
/* -------------------------------------------------------------------------- */

const saveGroups = async (req, res) => {
    const itemean = getItemean(req);
    const enteredByCode = getEnteredByCode(req);
    const groups = req.body?.groups;

    if (!isValidItemean(itemean)) {
        return res.status(400).json({
            success: false,
            message: "رقم الكارتة غير صحيح.",
        });
    }

    if (!enteredByCode) {
        return res.status(401).json({
            success: false,
            message: "تعذر تحديد كود المستخدم.",
        });
    }

    if (!Array.isArray(groups)) {
        return res.status(400).json({
            success: false,
            message: "بيانات الربط غير صحيحة.",
        });
    }

    const normalizedGroups = [];
    const usedFullBarcodes = new Set();
    const usedFilletBarcodes = new Set();

    for (const group of groups) {
        const fullBarcode = cleanText(group?.fullBarcode);

        const filletBarcodes = Array.isArray(group?.filletBarcodes)
            ? group.filletBarcodes.map(cleanText).filter(Boolean)
            : [];

        if (!fullBarcode) {
            return res.status(400).json({
                success: false,
                message: "يجب تحديد باركود السمك الكامل.",
            });
        }

        if (usedFullBarcodes.has(fullBarcode)) {
            return res.status(400).json({
                success: false,
                message: `باركود الكامل ${fullBarcode} مكرر.`,
            });
        }

        usedFullBarcodes.add(fullBarcode);

        if (filletBarcodes.includes(fullBarcode)) {
            return res.status(400).json({
                success: false,
                message: "لا يمكن ربط الباركود بنفسه.",
            });
        }

        for (const filletBarcode of filletBarcodes) {
            if (usedFilletBarcodes.has(filletBarcode)) {
                return res.status(400).json({
                    success: false,
                    message: `باركود الجزل ${filletBarcode} مرتبط بأكثر من كامل.`,
                });
            }

            usedFilletBarcodes.add(filletBarcode);
        }

        normalizedGroups.push({
            fullBarcode,
            filletBarcodes: [...new Set(filletBarcodes)],
        });
    }

    let transaction;

    try {
        const openBarcodes = await getOpenBarcodes(itemean);

        const openBarcodeMap = new Map(
            openBarcodes.map((row) => [
                cleanText(row.Barcode),
                row,
            ])
        );

        for (const group of normalizedGroups) {
            const fullRow = openBarcodeMap.get(group.fullBarcode);

            if (!fullRow) {
                return res.status(400).json({
                    success: false,
                    message: `باركود الكامل ${group.fullBarcode} غير مفتوح للبيع أو لا يتبع هذه الكارتة.`,
                });
            }

            for (const filletBarcode of group.filletBarcodes) {
                const filletRow = openBarcodeMap.get(filletBarcode);

                if (!filletRow) {
                    return res.status(400).json({
                        success: false,
                        message: `باركود الجزل ${filletBarcode} غير مفتوح للبيع أو لا يتبع هذه الكارتة.`,
                    });
                }
            }
        }

        for (const fullBarcode of usedFullBarcodes) {
            if (usedFilletBarcodes.has(fullBarcode)) {
                return res.status(400).json({
                    success: false,
                    message: `الباركود ${fullBarcode} مستخدم ككامل وجزل في نفس الوقت.`,
                });
            }
        }

        const pool = await retailPoolPromise;

        transaction = new sql.Transaction(pool);
        await transaction.begin();

        await new sql.Request(transaction)
            .input("itemean", sql.VarChar(13), itemean)
            .query(`
                DELETE FROM dbo.FishBarcodeGroups
                WHERE Iteamean = @itemean;
            `);

        for (const group of normalizedGroups) {
            const parentResult = await new sql.Request(transaction)
                .input("itemean", sql.VarChar(13), itemean)
                .input("fullBarcode", sql.VarChar(50), group.fullBarcode)
                .input("enteredByCode", sql.NVarChar(50), enteredByCode)
                .query(`
                    INSERT INTO dbo.FishBarcodeGroups (
                        Iteamean,
                        FullBarcode,
                        EnteredByCode
                    )
                    OUTPUT INSERTED.Id
                    VALUES (
                        @itemean,
                        @fullBarcode,
                        @enteredByCode
                    );
                `);

            const groupId = parentResult.recordset[0].Id;

            for (const filletBarcode of group.filletBarcodes) {
                await new sql.Request(transaction)
                    .input("groupId", sql.Int, groupId)
                    .input("filletBarcode", sql.VarChar(50), filletBarcode)
                    .query(`
                        INSERT INTO dbo.FishBarcodeGroupItems (
                            GroupId,
                            FilletBarcode
                        )
                        VALUES (
                            @groupId,
                            @filletBarcode
                        );
                    `);
            }
        }

        await transaction.commit();

        return res.json({
            success: true,
            message: "تم حفظ روابط السمك الكامل والجزل بنجاح.",
            itemean,
            groupsCount: normalizedGroups.length,
            filletBarcodesCount: usedFilletBarcodes.size,
        });
    } catch (error) {
        if (transaction) {
            try {
                await transaction.rollback();
            } catch (rollbackError) {
                console.error(
                    "Fish barcode groups rollback error:",
                    rollbackError
                );
            }
        }

        console.error("Fish barcode groups save error:", error);

        return res.status(500).json({
            success: false,
            message: "حدث خطأ أثناء حفظ روابط السمك الكامل والجزل.",
            error: error.message,
        });
    }
};

/* -------------------------------------------------------------------------- */
/* DELETE /:itemean/:groupId                                                  */
/* -------------------------------------------------------------------------- */

const deleteGroup = async (req, res) => {
    try {
        const itemean = getItemean(req);
        const groupId = Number(req.params.groupId);

        if (
            !isValidItemean(itemean) ||
            !Number.isInteger(groupId) ||
            groupId <= 0
        ) {
            return res.status(400).json({
                success: false,
                message: "بيانات الحذف غير صحيحة.",
            });
        }

        const pool = await retailPoolPromise;

        const result = await pool.request()
            .input("itemean", sql.VarChar(13), itemean)
            .input("groupId", sql.Int, groupId)
            .query(`
                DELETE FROM dbo.FishBarcodeGroups
                WHERE Id = @groupId
                    AND Iteamean = @itemean;

                SELECT @@ROWCOUNT AS DeletedCount;
            `);

        const deletedCount =
            result.recordset?.[0]?.DeletedCount ?? 0;

        if (!deletedCount) {
            return res.status(404).json({
                success: false,
                message: "مجموعة الربط غير موجودة.",
            });
        }

        return res.json({
            success: true,
            message: "تم حذف مجموعة الربط بنجاح.",
        });
    } catch (error) {
        console.error("Fish barcode groups delete error:", error);

        return res.status(500).json({
            success: false,
            message: "حدث خطأ أثناء حذف مجموعة الربط.",
            error: error.message,
        });
    }
};

/* -------------------------------------------------------------------------- */
/* Exports                                                                    */
/* -------------------------------------------------------------------------- */

export default {
    getAllGroups,
    getSelection,
    getGroups,
    saveGroups,
    deleteGroup,
};
