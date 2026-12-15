const router = require('express').Router()
const multer = require('multer')
const security = require('../../middleware/security')
const { privilege } = require('../../constants/roleMap')
const response = require('../../helpers/response')
const { productTemplate, previewProducts, importProducts, stockTemplate, stockTemplateOptions, stockTemplateProducts, previewStock, importStock, customerTemplate, previewCustomers, importCustomers, previewImages, uploadImages, onlineStatus, onlineProducts, onlineSearch, onlineSave, onlinePhoto } = require('../../controllers/migrationController')

const canMigrate = security.role(privilege.admin.migration)
// Adding stock also needs the right to add stock elsewhere (/sale/stock/create)
const canAddStock = security.role(privilege.product.create)
// Creating customers also needs the right to create them on the customer page
const canAddCustomer = security.role(privilege.customer.create)

// Kept in memory: the Excel is only read; images are only stored once matched
const excelUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } }).single('excel')
const imageUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024, files: 20 },
    fileFilter: (_req, file, cb) => cb(null, /^image\//.test(file.mimetype)),
}).array('files', 20)
const photoUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, cb) => cb(null, /^image\//.test(file.mimetype)),
}).single('file')

// Upload errors (too big, too many) as a message instead of a crash
const withUpload = (upload, handler) => (req, res) => upload(req, res, (err) => {
    if (err) {
        const msg = err.code === 'LIMIT_FILE_SIZE' ? 'A file is too big (images 5 MB, Excel 10 MB)'
            : err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE' ? 'Send at most 20 images at a time'
            : 'Upload failed'
        return response.failure(422, { msg }, res)
    }
    handler(req, res)
})

router.get('/product/template', canMigrate, productTemplate)
router.post('/product/preview', canMigrate, withUpload(excelUpload, previewProducts))
router.post('/product/import', canMigrate, security.audit(), importProducts)
router.get('/stock/template', canMigrate, stockTemplate)
router.get('/stock/template/options', canMigrate, stockTemplateOptions)
router.post('/stock/template/products', canMigrate, stockTemplateProducts)
router.post('/stock/template', canMigrate, stockTemplate)
router.post('/stock/preview', canMigrate, withUpload(excelUpload, previewStock))
router.post('/stock/import', canMigrate, canAddStock, security.audit(), importStock)
router.get('/customer/template', canMigrate, customerTemplate)
router.post('/customer/preview', canMigrate, withUpload(excelUpload, previewCustomers))
router.post('/customer/import', canMigrate, canAddCustomer, security.audit(), importCustomers)
router.post('/image/preview', canMigrate, previewImages)
router.post('/image/upload', canMigrate, security.audit(), withUpload(imageUpload, uploadImages))

// Find product photos online (Pexels) and save the picked ones
router.get('/online/status', canMigrate, onlineStatus)
router.post('/online/products', canMigrate, onlineProducts)
router.post('/online/search', canMigrate, onlineSearch)
router.post('/online/save', canMigrate, security.audit(), onlineSave)
router.post('/online/photo', canMigrate, security.audit(), withUpload(photoUpload, onlinePhoto))

module.exports = router
