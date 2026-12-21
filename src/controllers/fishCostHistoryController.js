
import {
  retailPoolPromise,
  sql,
} from "../config/db.js";

const cleanText = (value) => String(value ?? "").trim();

const isValidDate = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;

  const date = new Date(`${value}T00:00:00.000Z`);

  return (
    !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value
  );
};

const fishCostHistoryController = {
  getAllCostHistory: async (req, res) => {
    try {
      const fromDate = cleanText(req.query.fromDate);
      const toDate = cleanText(req.query.toDate);
      const search = cleanText(req.query.search);
      const fishTypeCode = cleanText(req.query.fishTypeCode);

      const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
      const limit = Math.min(
        200,
        Math.max(10, Number.parseInt(req.query.limit, 10) || 50),
      );

      if (fromDate && !isValidDate(fromDate)) {
        return res.status(400).json({
          success: false,
          message: "تاريخ البداية غير صحيح.",
        });
      }

      if (toDate && !isValidDate(toDate)) {
        return res.status(400).json({
          success: false,
          message: "تاريخ النهاية غير صحيح.",
        });
      }

      if (fromDate && toDate && fromDate > toDate) {
        return res.status(400).json({
          success: false,
          message: "تاريخ البداية يجب أن يكون قبل تاريخ النهاية.",
        });
      }

      if (
        fishTypeCode &&
        !["normal", "whole"].includes(fishTypeCode)
      ) {
        return res.status(400).json({
          success: false,
          message: "نوع السمك غير صحيح.",
        });
      }

      const pool = await retailPoolPromise;

      const request = pool.request();

      request.input("fromDate", sql.Date, fromDate || null);
      request.input("toDate", sql.Date, toDate || null);
      request.input(
        "search",
        sql.NVarChar(200),
        search ? `%${search}%` : null,
      );
      request.input(
        "fishTypeCode",
        sql.VarChar(50),
        fishTypeCode || null,
      );

      request.input("offset", sql.Int, (page - 1) * limit);
      request.input("limit", sql.Int, limit);

      const result = await request.query(`
        ;WITH FilteredHistory AS (
          SELECT
            b.Id AS BatchId,
            LTRIM(RTRIM(b.Iteamean)) AS Iteamean,
            i.a_name AS ItemName,
            ft.Code AS FishTypeCode,
            b.EnteredByCode,
            b.CreatedAt AS BatchCreatedAt,

            bi.Id AS ItemId,
            bi.CostNumber,
            bi.Barcode,
            bi.OldCostPrice,
            bi.NewCostPrice,
            bi.SelectionType,
            bi.Notes,
            bi.CreatedAt AS ItemCreatedAt,

            CASE
              WHEN ft.Code = 'whole'
                THEN fillets.FilletBarcodes
              ELSE NULL
            END AS FilletBarcodes

          FROM dbo.FishCostBatches AS b

          INNER JOIN dbo.FishTypes AS ft
            ON ft.Id = b.FishTypeId

          INNER JOIN dbo.FishCostBatchItems AS bi
            ON bi.BatchId = b.Id

          LEFT JOIN dbo.sys_item AS i
            ON LTRIM(RTRIM(i.itemean)) =
               LTRIM(RTRIM(b.Iteamean))

          OUTER APPLY (
            SELECT
              STRING_AGG(
                CAST(LTRIM(RTRIM(gi.FilletBarcode)) AS NVARCHAR(MAX)),
                ','
              ) AS FilletBarcodes

            FROM dbo.FishBarcodeGroups AS g

            INNER JOIN dbo.FishBarcodeGroupItems AS gi
              ON gi.GroupId = g.Id

            WHERE
              LTRIM(RTRIM(g.Iteamean)) =
                LTRIM(RTRIM(b.Iteamean))
              AND LTRIM(RTRIM(g.FullBarcode)) =
                LTRIM(RTRIM(bi.Barcode))
          ) AS fillets

          WHERE
            (
              @fromDate IS NULL
              OR b.CreatedAt >= @fromDate
            )
            AND
            (
              @toDate IS NULL
              OR b.CreatedAt < DATEADD(DAY, 1, @toDate)
            )
            AND
            (
              @fishTypeCode IS NULL
              OR ft.Code = @fishTypeCode
            )
            AND
            (
              @search IS NULL
              OR LTRIM(RTRIM(b.Iteamean)) LIKE @search
              OR ISNULL(i.a_name, '') LIKE @search
              OR LTRIM(RTRIM(bi.Barcode)) LIKE @search
              OR ISNULL(b.EnteredByCode, '') LIKE @search
            )
        )

        SELECT
          *,
          COUNT(*) OVER() AS TotalCount

        FROM FilteredHistory

        ORDER BY
          BatchCreatedAt DESC,
          BatchId DESC,
          CostNumber ASC

        OFFSET @offset ROWS
        FETCH NEXT @limit ROWS ONLY;
      `);

      const history = result.recordset ?? [];

      const totalCount = history.length
        ? Number(history[0].TotalCount)
        : 0;

      const cleanHistory = history.map(({ TotalCount, ...row }) => ({
        ...row,
        FilletBarcodes: row.FilletBarcodes
          ? row.FilletBarcodes
              .split(",")
              .map((barcode) => barcode.trim())
              .filter(Boolean)
          : [],
      }));

      return res.json({
        success: true,

        history: cleanHistory,

        pagination: {
          page,
          limit,
          totalCount,
          totalPages: Math.ceil(totalCount / limit),
          hasNextPage: page * limit < totalCount,
          hasPreviousPage: page > 1,
        },

        filters: {
          fromDate: fromDate || null,
          toDate: toDate || null,
          search: search || null,
          fishTypeCode: fishTypeCode || null,
        },
      });
    } catch (error) {
      console.error("getAllFishCostHistory error:", error);

      return res.status(500).json({
        success: false,
        message: "حدث خطأ أثناء تحميل سجل جميع تكاليف السمك.",
        error: error.message,
      });
    }
  },
};

export default fishCostHistoryController;
