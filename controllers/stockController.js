const ProductStock = require('../models/ProductStock')
const ProductColor = require('../models/ProductColor')
const ProductOption = require('../models/ProductOption')
const ProductProperty = require('../models/ProductProperty')
const Product = require('../models/Product')
const response = require('../helpers/response')
const { failureMsg } = require('../constants/responseMsg')
const { extractJoiErrors } = require('../helpers/utils')
const { createStockValidation, convertStockValidation } = require('../middleware/validations/stockValidation')
const { createProductValidation } = require('../middleware/validations/productValidation')
const CustomerOption = require('../models/CustomerOption')
const StockConversion = require('../models/StockConversion')
const { createProductRecord } = require('./productController')
const Category = require('../models/Category')
const Brand = require('../models/Brand')
const mongoose = require('mongoose')
const ProductPriceHistory = require('../models/ProductPriceHistory')
const { Workbook } = require('exceljs')
const { worksheetOption } = require('../configs/excel')
const moment = require('moment')
const { canViewCost } = require('../helpers/stockCost')

exports.stock = async (req, res) => {
    const product = req.query.productId
    try {
        ProductStock.find({ isDeleted: false, product }).populate('color').populate('options')
            .populate({ path: 'conversion', select: 'fromProduct quantity direction ratio', populate: { path: 'fromProduct', select: 'name' } })
            .exec((err, stocks) => {
            if (err) return response.failure(422, { msg: failureMsg.trouble }, res, err)

            // Sort so that items with quantity === 0 appear last,
            // and within those groups sort by created date (newest first).
            stocks.sort((a, b) => {
                const aZero = !a.quantity || a.quantity === 0
                const bZero = !b.quantity || b.quantity === 0
                if (aZero !== bZero) return aZero ? 1 : -1

                const aDate = a.createdAt ? new Date(a.createdAt) : (a._id && a._id.getTimestamp ? a._id.getTimestamp() : new Date())
                const bDate = b.createdAt ? new Date(b.createdAt) : (b._id && b._id.getTimestamp ? b._id.getTimestamp() : new Date())
                return bDate - aDate
            })

            return response.success(200, { data: stocks }, res)
        })
    } catch (err) {
        return response.failure(422, { msg: failureMsg.trouble }, res, err)
    }
}

exports.product = async (req, res) => {
    try {
        const product = await Product.findById(req.params.id)
            .populate('images').populate({ path: 'stocks', model: ProductStock }).populate({ path: 'colors', model: ProductColor }).populate({ path: 'customers', model: CustomerOption }).populate({ path: 'options', model: ProductOption }).populate('brand').populate('category').populate('properties')

        return response.success(200, { data: product }, res)
    } catch (err) {
        if (err) return response.failure(422, { msg: failureMsg.trouble }, res, err)
    }   
}

exports.detail = async (req, res) => {
    try {
        const stock = await ProductStock.findById(req.params.id).populate({ path: 'options', model: ProductOption, populate: { path: 'property', model: ProductProperty, select: 'name' } })

        return response.success(200, { data: stock }, res)
    } catch (err) {
        if (err) return response.failure(422, { msg: failureMsg.trouble }, res, err)
    }   
}

const hasNewPrice = (body) => body.newPrice !== undefined && body.newPrice !== null && body.newPrice !== ''

// Changing the selling price is a product update, so it needs that privilege
const canChangePrice = (user) => !!user?.role?.privilege?.product?.update

// Sets the product's selling price and logs the change. Does nothing when the
// price and currency are unchanged. Returns an undo for runs without a session.
const applyNewPrice = async ({ productId, newPrice, newCurrency, cost, costCurrency, source, stock, userId, session }) => {
    const product = await Product.findById(productId).select('price currency').session(session || null)
    if (!product) return null
    const currency = newCurrency || product.currency || 'USD'
    const price = Number(newPrice)
    if (product.price === price && product.currency === currency) return null

    // updateOne (not findOneAndUpdate) so the image hook on Product doesn't run
    await Product.updateOne({ _id: productId }, { price, currency }, { session })
    const [history] = await ProductPriceHistory.create([{
        product: productId,
        oldPrice: product.price,
        oldCurrency: product.currency,
        newPrice: price,
        newCurrency: currency,
        cost,
        costCurrency,
        source,
        stock,
        createdBy: userId,
    }], { session })
    return async () => {
        await Product.updateOne({ _id: productId }, { price: product.price, currency: product.currency })
        await ProductPriceHistory.deleteOne({ _id: history._id })
    }
}

const splitPrice = (body) => {
    const { newPrice, newPriceCurrency, ...rest } = body
    return { stockBody: rest, newPrice, newPriceCurrency }
}

exports.createStock = async (req, res) => {
    const { error } = createStockValidation.validate(req.body, { abortEarly: false })
    if (error) return response.failure(422, extractJoiErrors(error), res)
    if (hasNewPrice(req.body) && !canChangePrice(req.user)) return response.failure(401, { msg: 'You do not have permission to change the price!' }, res)
    const { stockBody: body, newPrice, newPriceCurrency } = splitPrice(req.body)

    try {
        ProductStock.create({...body, createdBy: req.user.id, totalQuantity: body.quantity}, async (err, stock) => {
            if (err) {
                switch (err.code) {
                    case 11000:
                        return response.failure(422, { msg: 'Stock already exists!' }, res, err)
                    default:
                        return response.failure(422, { msg: err.message }, res, err)
                }
            }

            if (!stock) return response.failure(422, { msg: 'No stock created!' }, res, err)
            if (hasNewPrice(req.body)) {
                try {
                    await applyNewPrice({ productId: stock.product, newPrice, newCurrency: newPriceCurrency, cost: stock.cost, costCurrency: stock.currency, source: 'STOCK_CREATE', stock: stock._id, userId: req.user.id })
                } catch (priceErr) {
                    return response.failure(422, { msg: 'Stock was added but the price could not be updated' }, res, priceErr)
                }
            }
            response.success(200, { msg: 'Stock has created successfully', data: stock }, res)
        })
    } catch (err) {
        return response.failure(422, { msg: failureMsg.trouble }, res, err)
    }
}

exports.updateStock = async (req, res) => {
    const { error } = createStockValidation.validate(req.body, { abortEarly: false })
    if (error) return response.failure(422, extractJoiErrors(error), res)
    if (hasNewPrice(req.body) && !canChangePrice(req.user)) return response.failure(401, { msg: 'You do not have permission to change the price!' }, res)
    const { stockBody: body, newPrice, newPriceCurrency } = splitPrice(req.body)

    try {
        ProductStock.findByIdAndUpdate(req.params.id, {...body, totalQuantity: body.quantity}, { new: true }, async (err, stock) => {
            if (err) return response.failure(422, { msg: err.message }, res, err)
            if (!stock) return response.failure(422, { msg: 'No stock updated!' }, res, err)
            if (hasNewPrice(req.body)) {
                try {
                    await applyNewPrice({ productId: stock.product, newPrice, newCurrency: newPriceCurrency, cost: stock.cost, costCurrency: stock.currency, source: 'STOCK_UPDATE', stock: stock._id, userId: req.user.id })
                } catch (priceErr) {
                    return response.failure(422, { msg: 'Stock was updated but the price could not be updated' }, res, priceErr)
                }
            }

            response.success(200, { msg: 'Stock has updated successfully', data: stock }, res)
        })
    } catch (err) {
        return response.failure(422, { msg: failureMsg.trouble }, res, err)
    }
}

exports.disableStock = async (req, res) => {
    try {
        ProductStock.findByIdAndRemove(req.params.id, async (err, stock) => {
            if (err) return response.failure(422, { msg: err.message }, res, err)
            if (!stock) return response.failure(422, { msg: 'No stock deleted!' }, res, err)

            const product = await Product.findById(stock.product)
            product.stocks = product.stocks.filter(item => !item._id.equals(stock._id))
            product.save()
            response.success(200, { msg: 'Stock has deleted successfully', data: stock }, res)
        })
    } catch (err) {
        return response.failure(422, { msg: failureMsg.trouble }, res, err)
    }
}

class ConversionError extends Error {
    constructor(msg, code = 422) {
        super(msg)
        this.code = code
    }
}

const isTransactionUnsupported = (err) =>
    err?.code === 20 || /Transaction numbers are only allowed|replica set/i.test(err?.message || '')

// Runs `work` in a Mongo transaction. A standalone Mongo (no replica set) can't
// run transactions, so `work` then runs without a session and undoes its own
// writes if a later step fails.
const runAtomic = async (work) => {
    const session = await mongoose.startSession()
    try {
        let result
        await session.withTransaction(async () => {
            result = await work(session)
        })
        return result
    } catch (err) {
        if (!isTransactionUnsupported(err)) throw err
        return work(null)
    } finally {
        session.endSession()
    }
}

exports.convert = async (req, res) => {
    const { error, value: body } = convertStockValidation.validate(req.body, { abortEarly: false })
    if (error) return response.failure(422, extractJoiErrors(error), res)

    if (body.newProduct && !req.user.role?.privilege?.product?.create) {
        return response.failure(401, { msg: 'You do not have permission to create product!' }, res)
    }
    // A new product already gets its own price; New Price is for an existing target
    if (hasNewPrice(body) && body.newProduct) return response.failure(422, { msg: 'Set the price on the new product instead' }, res)
    if (hasNewPrice(body) && !canChangePrice(req.user)) return response.failure(401, { msg: 'You do not have permission to change the price!' }, res)

    const { fromProduct, toProduct, newProduct, direction, ratio, quantity, note } = body
    if (direction === 'merge' && quantity % ratio !== 0) {
        return response.failure(422, { msg: `Quantity must be a multiple of ${ratio} to combine` }, res)
    }
    const producedQuantity = direction === 'merge' ? quantity / ratio : quantity * ratio
    const sellRate = req.user.drawer?.sellRate || 4000

    try {
        const result = await runAtomic(async (session) => {
            // Writes to undo when running without a transaction
            const undo = []
            try {
                const source = await Product.findOne({ _id: fromProduct, isDeleted: false }).session(session)
                if (!source) throw new ConversionError('Product not found', 404)

                const stocks = await ProductStock.find({ product: fromProduct, quantity: { $gt: 0 } })
                    .sort({ createdAt: 1, _id: 1 })
                    .session(session)
                const available = stocks.reduce((total, stock) => total + stock.quantity, 0)
                if (available < quantity) throw new ConversionError(`Not enough stock, only ${available} available`)

                // Target product: an existing one or a new one based on the source
                let target
                if (toProduct) {
                    target = await Product.findOne({ _id: toProduct, isDeleted: false }).session(session)
                    if (!target) throw new ConversionError('Target product not found', 404)
                    if (!target.isStock) {
                        await Product.updateOne({ _id: target._id }, { isStock: true }, { session })
                        undo.push(() => Product.updateOne({ _id: target._id }, { isStock: false }))
                    }
                } else {
                    const productBody = {
                        ...newProduct,
                        brand: newProduct.brand || source.brand?.toString(),
                        category: newProduct.category || source.category?.toString(),
                        // The dialog defaults to the source's photos; without any, fall back to its profile
                        profile: newProduct.profile || (newProduct.images ? null : source.profile),
                        images: newProduct.images || [],
                        isStock: true,
                        status: newProduct.status ?? true,
                    }
                    const { error: productError } = createProductValidation.validate(productBody, { abortEarly: false })
                    if (productError) throw new ConversionError(productError.details?.[0]?.message || 'Invalid product')
                    target = await createProductRecord(productBody, req.user.id, session)
                    undo.push(() => Promise.all([
                        Product.deleteOne({ _id: target._id }),
                        Category.updateOne({ _id: target.category }, { $pull: { products: target._id } }),
                        Brand.updateOne({ _id: target.brand }, { $pull: { products: target._id } }),
                    ]))
                }

                // Take bundles oldest batch first, like a sale does
                let remaining = quantity
                const consumedStocks = []
                for (const stock of stocks) {
                    if (remaining < 1) break
                    const take = Math.min(remaining, stock.quantity)
                    const { modifiedCount } = await ProductStock.updateOne(
                        { _id: stock._id, quantity: { $gte: take } },
                        { $inc: { quantity: -take } },
                        { session }
                    )
                    if (!modifiedCount) throw new ConversionError('Stock changed while converting, please try again')
                    undo.push(() => ProductStock.updateOne({ _id: stock._id }, { $inc: { quantity: take } }))
                    consumedStocks.push({ stock: stock._id, quantity: take, cost: stock.cost * take, currency: stock.currency })
                    remaining -= take
                }

                // Batches can be priced in different currencies; mixed costs are totalled in USD
                const currencies = [...new Set(consumedStocks.map(stock => stock.currency || 'USD'))]
                const currency = currencies.length === 1 ? currencies[0] : 'USD'
                const totalCost = consumedStocks.reduce((total, stock) => {
                    if (currency === 'USD' && stock.currency === 'KHR') return total + stock.cost / sellRate
                    return total + stock.cost
                }, 0)

                const conversionId = new mongoose.Types.ObjectId()
                // Inserted directly: the ProductStock save hook reads the product
                // outside the session, which fails for a product created above
                const createdStock = new ProductStock({
                    cost: totalCost / producedQuantity,
                    currency,
                    quantity: producedQuantity,
                    totalQuantity: producedQuantity,
                    product: target._id,
                    conversion: conversionId,
                })
                const now = new Date()
                await ProductStock.collection.insertOne({ ...createdStock.toObject(), createdAt: now, updatedAt: now }, { session })
                undo.push(() => ProductStock.deleteOne({ _id: createdStock._id }))
                await Product.updateOne({ _id: target._id }, { $push: { stocks: createdStock._id } }, { session })
                undo.push(() => Product.updateOne({ _id: target._id }, { $pull: { stocks: createdStock._id } }))

                const [conversion] = await StockConversion.create([{
                    _id: conversionId,
                    fromProduct,
                    toProduct: target._id,
                    quantity,
                    direction,
                    ratio,
                    producedQuantity,
                    consumedStocks,
                    createdStock: createdStock._id,
                    totalCost,
                    currency,
                    isNewProduct: !toProduct,
                    note,
                    createdBy: req.user.id,
                }], { session })
                undo.push(() => StockConversion.deleteOne({ _id: conversionId }))

                if (hasNewPrice(body)) {
                    const revertPrice = await applyNewPrice({ productId: target._id, newPrice: body.newPrice, newCurrency: body.newPriceCurrency, cost: createdStock.cost, costCurrency: createdStock.currency, source: 'CONVERSION', stock: createdStock._id, userId: req.user.id, session })
                    if (revertPrice) undo.push(revertPrice)
                }

                // updateOne (not findOneAndUpdate) so the image hook on Product doesn't run
                await Product.updateOne({ _id: fromProduct }, { lastConversion: { product: target._id, direction, ratio } }, { session })

                return { conversion, targetProduct: target, createdStock, remaining: available - quantity }
            } catch (err) {
                if (!session) {
                    for (const revert of undo.reverse()) await revert().catch(() => {})
                }
                throw err
            }
        })

        return response.success(200, { msg: `Converted ${quantity} into ${producedQuantity} successfully`, data: result }, res)
    } catch (err) {
        if (err instanceof ConversionError) return response.failure(err.code, { msg: err.message }, res)
        if (err?.code === 11000) return response.failure(422, { msg: 'Product already exists!' }, res, err)
        return response.failure(422, { msg: err?.message || failureMsg.trouble }, res, err)
    }
}

exports.listConversion = async (req, res) => {
    try {
        const productId = req.params.productId
        const conversions = await StockConversion.find({ $or: [{ fromProduct: productId }, { toProduct: productId }] })
            .sort({ createdAt: -1 })
            .populate('fromProduct', 'name')
            .populate('toProduct', 'name')
            .populate('createdBy', 'username')
        return response.success(200, { data: conversions }, res)
    } catch (err) {
        return response.failure(422, { msg: failureMsg.trouble }, res, err)
    }
}

// Selling-price changes for a product, newest first
exports.listPriceHistory = async (req, res) => {
    try {
        const history = await ProductPriceHistory.find({ product: req.params.productId })
            .sort({ createdAt: -1 })
            .populate('createdBy', 'username')
        return response.success(200, { data: history }, res)
    } catch (err) {
        return response.failure(422, { msg: failureMsg.trouble }, res, err)
    }
}

// Excel of the stock on hand: one row per batch still holding stock, products by
// name and each product's batches oldest first (the order sales take them in,
// see stockCost in productController), then a total row per product. Cost
// columns are left out for roles without product.viewCost.
exports._export = async (req, res) => {
    try {
        const languages = Array.isArray(req.body?.languages) && req.body.languages.length ? req.body.languages : ['English']
        const withCost = canViewCost(req.user)

        const products = await Product.find({ isDeleted: { $ne: true }, isStock: true })
            .select('name code price currency brand category')
            .populate({ path: 'brand', model: Brand, select: 'name' })
            .populate({ path: 'category', model: Category, select: 'name' })
            .lean()
        const stocks = await ProductStock.find({
            product: { $in: products.map((product) => product._id) },
            isDeleted: { $ne: true },
            quantity: { $gt: 0 },
        })
            .sort({ _id: 1 })
            .select('product cost currency quantity totalQuantity code expireAt color options createdAt')
            .populate({ path: 'color', model: ProductColor, select: 'name' })
            .populate({ path: 'options', model: ProductOption, select: 'name' })
            .lean()

        const byProduct = new Map()
        stocks.forEach((stock) => {
            const key = String(stock.product)
            if (!byProduct.has(key)) byProduct.set(key, [])
            byProduct.get(key).push(stock)
        })

        const english = (value) => value?.English || Object.values(value || {}).find(Boolean) || ''
        const byText = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true })
        const listed = products
            .filter((product) => byProduct.has(String(product._id)))
            .sort((a, b) => byText(english(a.name), english(b.name)))

        const workbook = new Workbook()
        const worksheet = workbook.addWorksheet('STOCK', {
            ...worksheetOption,
            // Batch rows are grouped under their product (collapsible in Excel)
            properties: { outlineProperties: { summaryBelow: false } },
        })

        // Product rows and the batch rows below them share the columns: each
        // column has a product field name (blue header) and a batch field name
        // (green header). The quantities and value line up in the last columns.
        const NUMBER = '#,##0.##'
        const MONEY = '#,##0.00##'
        const productFields = [
            ...languages.map((lang) => ({ key: `name${lang}`, header: `NAME_${lang}`.toUpperCase(), width: 30 })),
            { key: 'code', header: 'PRODUCT_CODE', width: 16 },
            { key: 'brand', header: 'BRAND', width: 16 },
            { key: 'category', header: 'CATEGORY', width: 16 },
            { key: 'price', header: 'PRICE', width: 12, numFmt: MONEY },
            { key: 'priceCurrency', header: 'PRICE_CURRENCY', width: 15 },
        ]
        const batchFields = [
            { key: 'batchCode', header: 'BATCH_CODE', width: 16 },
            { key: 'variant', header: 'COLOR / OPTION', width: 18 },
            { key: 'addedAt', header: 'ADDED_AT', width: 12 },
            { key: 'expireAt', header: 'EXPIRE_AT', width: 12 },
            { key: 'nextOut', header: 'NEXT_OUT', width: 11, center: true },
            ...(withCost ? [
                { key: 'cost', header: 'COST', width: 12, numFmt: MONEY },
                { key: 'currency', header: 'COST_CURRENCY', width: 15 },
            ] : []),
        ]
        const sharedFields = [
            { key: 'totalQuantity', header: 'QTY_ADDED', width: 11, numFmt: NUMBER },
            { key: 'quantity', header: 'QTY_LEFT', width: 11, numFmt: NUMBER },
            ...(withCost ? [{ key: 'value', header: 'STOCK_VALUE', width: 18, numFmt: MONEY }] : []),
        ]
        const middle = Math.max(productFields.length, batchFields.length)
        const columnCount = 1 + middle + sharedFields.length
        // Column number of each field, for the product layout and the batch layout
        const place = (fields) => {
            const at = { no: 1 }
            fields.forEach((field, i) => { at[field.key] = 2 + i })
            sharedFields.forEach((field, i) => { at[field.key] = 2 + middle + i })
            return at
        }
        const productAt = place(productFields)
        const batchAt = place(batchFields)
        const fieldOf = Object.fromEntries([...productFields, ...batchFields, ...sharedFields].map((field) => [field.key, field]))
        worksheet.columns = Array.from({ length: columnCount }, (_, i) => {
            const column = i + 1
            const widths = [...productFields, ...batchFields, ...sharedFields]
                .filter((field) => productAt[field.key] === column || batchAt[field.key] === column)
                .map((field) => field.width)
            return { width: column === 1 ? 6 : Math.max(10, ...widths) }
        })

        const colors = {
            productHead: '1F4E79', product: 'DDEBF7',
            batchHead: '548235', batch: 'EEF6E8',
            border: 'BFBFBF',
        }
        const fill = (argb) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } })
        const line = { style: 'thin', color: { argb: colors.border } }
        // Writes values at their columns and colours the whole row
        const addRow = (at, values, { background, font = {}, height }) => {
            const row = worksheet.addRow([])
            for (let column = 1; column <= columnCount; column++) {
                const cell = row.getCell(column)
                cell.fill = fill(background)
                cell.border = { top: line, left: line, bottom: line, right: line }
                cell.font = { size: 11, ...font }
                cell.alignment = { vertical: 'middle', horizontal: column === 1 ? 'center' : undefined }
            }
            Object.entries(values).forEach(([key, value]) => {
                if (!at[key] || value === undefined || value === null || value === '') return
                const cell = row.getCell(at[key])
                cell.value = value
                const field = fieldOf[key]
                if (field?.numFmt && typeof value === 'number') cell.numFmt = field.numFmt
                if (field?.center) cell.alignment = { vertical: 'middle', horizontal: 'center' }
            })
            if (height) row.height = height
            return row
        }

        const headerFont = { bold: true, color: { argb: 'FFFFFF' } }
        const names = (fields) => Object.fromEntries(fields.map((field) => [field.key, field.header]))
        addRow(productAt, { no: 'NO', ...names(productFields), ...names(sharedFields) }, { background: colors.productHead, font: headerFont, height: 22 })
        worksheet.views = [{ state: 'frozen', ySplit: 1 }]
        // Each product's batches get their own header row (green), right below the product
        const batchHeader = { ...names(batchFields), ...names(sharedFields) }

        const day = (date) => (date ? moment(date).format('YYYY-MM-DD') : '')
        const round = (value) => Math.round(value * 10000) / 10000
        listed.forEach((product, index) => {
            const batches = byProduct.get(String(product._id))

            // Totals for the product row; the value is per cost currency when batches differ
            const valueByCurrency = {}
            let quantity = 0
            let totalQuantity = 0
            batches.forEach((stock) => {
                const currency = stock.currency || 'USD'
                valueByCurrency[currency] = round((valueByCurrency[currency] || 0) + (stock.cost || 0) * stock.quantity)
                quantity += stock.quantity
                totalQuantity += stock.totalQuantity || 0
            })
            const currencies = Object.keys(valueByCurrency)
            const value = currencies.length === 1
                ? valueByCurrency[currencies[0]]
                : currencies.map((currency) => `${valueByCurrency[currency]} ${currency}`).join(' + ')

            const productNames = {}
            languages.forEach((lang) => { productNames[`name${lang}`] = product.name?.[lang] || '' })
            addRow(productAt, {
                no: index + 1,
                ...productNames,
                code: product.code,
                brand: english(product.brand?.name),
                category: english(product.category?.name),
                price: product.price ?? 0,
                priceCurrency: product.currency || 'USD',
                totalQuantity,
                quantity,
                ...(withCost ? { value: currencies.length === 1 ? `${value} ${currencies[0]}` : value } : {}),
            }, { background: colors.product, font: { bold: true }, height: 20 })
            addRow(batchAt, batchHeader, { background: colors.batchHead, font: { bold: true, size: 10, color: { argb: 'FFFFFF' } } }).outlineLevel = 1

            // The first batch of each colour/option variant is the next one sold
            const seenVariants = new Set()
            batches.forEach((stock) => {
                const variantKey = `${stock.color?._id || ''}|${(stock.options || []).map((option) => option._id).sort().join(',')}`
                const nextOut = !seenVariants.has(variantKey)
                seenVariants.add(variantKey)
                const row = addRow(batchAt, {
                    batchCode: stock.code,
                    variant: [english(stock.color?.name), ...(stock.options || []).map((option) => english(option.name))].filter(Boolean).join(', '),
                    addedAt: day(stock.createdAt),
                    expireAt: day(stock.expireAt),
                    nextOut: nextOut ? 'YES' : '',
                    totalQuantity: stock.totalQuantity,
                    quantity: stock.quantity,
                    ...(withCost ? { cost: stock.cost ?? 0, currency: stock.currency || 'USD', value: round((stock.cost || 0) * stock.quantity) } : {}),
                }, { background: colors.batch, font: { color: { argb: '404040' } } })
                row.outlineLevel = 1
                if (nextOut) row.getCell(batchAt.nextOut).font = { bold: true, color: { argb: colors.batchHead } }
            })
        })

        const now = moment().format('YYYY-MM-DD HH:mm:ss')
        const file = await workbook.xlsx.writeBuffer()
        return response.success(200, { file, name: `STOCK_${now}.xlsx` }, res)
    } catch (err) {
        return response.failure(422, { msg: failureMsg.trouble }, res, err)
    }
}

// Shared with Admin > Migration > Stock import
exports.applyNewPrice = applyNewPrice
exports.canChangePrice = canChangePrice
