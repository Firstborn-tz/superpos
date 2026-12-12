import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import * as XLSX from 'xlsx'
import DashboardLayout from '@/components/layout/DashboardLayout'
import Modal from '@/components/common/Modal'
import { useAuthStore } from '@/store/authStore'
import { useDataStore } from '@/store/dataStore'
import { syncService } from '@/services/sync/syncService'
import { logActivity } from '@/services/activity/activityService'
import { toast } from '@/store/toastStore'
import type { Branch, InventoryItem, SaleRecord, StockAdjustmentReason, StockAdjustmentRecord } from '@/types'
import {
  formatCurrency,
  formatDate,
  formatDateTime,
  generateUniqueBarcode,
  generateBatchNumber,
  generateId,
  isExpired,
  isExpiringSoon,
  isLowStock,
  isOutOfStock,
} from '@/utils/helpers'
import { PlusIcon, SearchIcon, PrintIcon, BoxIcon, WarningIcon, ReportsIcon } from '@/components/common/Icons'
import { addBatch, adjustBatchQuantity, ensureBatches, getBatchStatusCounts } from '@/utils/batches'
import type { StockBatch } from '@/types'

type Filter = 'all' | 'in_stock' | 'low_stock' | 'expired'

const ADJUSTMENT_REASONS: { key: StockAdjustmentReason; label: string }[] = [
  { key: 'damage', label: 'Damaged' },
  { key: 'theft', label: 'Theft / Loss' },
  { key: 'spoilage', label: 'Spoilage' },
  { key: 'stock_take_correction', label: 'Stock-take correction' },
  { key: 'other', label: 'Other' },
]

function statusFor(item: InventoryItem) {
  if (isExpired(item.expiryDate)) return { label: 'Expired', cls: 'bg-red-100 text-danger' }
  if (isOutOfStock(item.currentStock)) return { label: 'Out of Stock', cls: 'bg-red-100 text-danger' }
  if (isLowStock(item.currentStock, item.initialStock)) return { label: 'Low Stock', cls: 'bg-amber-100 text-warning' }
  if (isExpiringSoon(item.expiryDate)) return { label: 'Expiring Soon', cls: 'bg-amber-100 text-warning' }
  return { label: 'In Stock', cls: 'bg-green-100 text-primary' }
}

export default function InventoryPage() {
  const user = useAuthStore((s) => s.user)
  const { inventory, sales, branches, upsertInventoryItem, removeInventoryItem, addStockAdjustment } = useDataStore()
  const navigate = useNavigate()
  const isAdmin = user?.role === 'admin'

  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [showAdd, setShowAdd] = useState(false)
  const [stockTarget, setStockTarget] = useState<InventoryItem | null>(null)
  const [adjustTarget, setAdjustTarget] = useState<InventoryItem | null>(null)
  const [detailTarget, setDetailTarget] = useState<InventoryItem | null>(null)
  const [priceTarget, setPriceTarget] = useState<InventoryItem | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<InventoryItem | null>(null)

  const scoped = useMemo(
    () => inventory.filter((i) => isAdmin || i.branchId === user?.branchId),
    [inventory, user, isAdmin],
  )

  const filtered = useMemo(() => {
    let list = scoped
    if (search.trim()) {
      const q = search.toLowerCase()
      list = list.filter((i) => i.productName.toLowerCase().includes(q) || i.barcode.includes(q))
    }
    if (filter === 'in_stock') list = list.filter((i) => i.currentStock > 0 && !isLowStock(i.currentStock, i.initialStock))
    if (filter === 'low_stock') list = list.filter((i) => isLowStock(i.currentStock, i.initialStock))
    if (filter === 'expired') list = list.filter((i) => isExpired(i.expiryDate))
    return list.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
  }, [scoped, search, filter])

  const totalValue = useMemo(() => scoped.reduce((s, i) => s + i.buyingPrice * i.currentStock, 0), [scoped])

  function handleExportInventory() {
    const rows: Record<string, string | number>[] = scoped.map((item) => ({
      'Product Name': item.productName,
      Quantity: item.currentStock,
      'Price per Product': item.buyingPrice,
      'Total Product Price': item.buyingPrice * item.currentStock,
    }))
    rows.push({
      'Product Name': 'TOTAL INVENTORY AMOUNT',
      Quantity: scoped.reduce((sum, item) => sum + item.currentStock, 0),
      'Price per Product': '',
      'Total Product Price': totalValue,
    })
    const worksheet = XLSX.utils.json_to_sheet(rows, {
      header: ['Product Name', 'Quantity', 'Price per Product', 'Total Product Price'],
    })
    worksheet['!cols'] = [{ wch: 32 }, { wch: 12 }, { wch: 20 }, { wch: 22 }]
    const workbook = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Inventory')
    XLSX.writeFile(workbook, 'inventory-list.xlsx')
  }

  function handleAddProduct(data: {
    productName: string
    buyingPrice: number
    sellingPrice: number
    quantity: number
    expiryDate: string
    branchId?: string
    branchName?: string
  }) {
    const createdAt = new Date().toISOString()
    const batchNumber = generateBatchNumber()
    const initialBatch: StockBatch = {
      id: generateId('batch'),
      quantity: data.quantity,
      buyingPrice: data.buyingPrice,
      expiryDate: data.expiryDate,
      batchNumber,
      receivedAt: createdAt,
    }
    const item: InventoryItem = {
      id: generateId('inv'),
      barcode: generateUniqueBarcode(inventory.map((existingItem) => existingItem.barcode)),
      productName: data.productName,
      buyingPrice: data.buyingPrice,
      sellingPrice: data.sellingPrice,
      currentStock: data.quantity,
      initialStock: data.quantity,
      expiryDate: data.expiryDate,
      batchNumber,
      createdAt,
      updatedAt: createdAt,
      branchId: data.branchId ?? user?.branchId,
      branchName: data.branchName ?? user?.branchName,
      batches: [initialBatch],
      hasExpiredBatches: false,
      expiredQuantity: 0,
    }
    upsertInventoryItem(item)
    syncService.addPendingOperation('ADD_PRODUCT', item)
    logActivity('ADD_PRODUCT', `Added product "${item.productName}" (${item.currentStock} units)`, user)
    toast.success('Product added')
    setShowAdd(false)
  }

  function handleAddStock(item: InventoryItem, quantity: number, expiryDate: string, buyingPrice: number) {
    const updated = { ...addBatch(item, {
      quantity,
      buyingPrice,
      expiryDate,
      batchNumber: generateBatchNumber(),
    }), updatedAt: new Date().toISOString() }
    upsertInventoryItem(updated)
    syncService.addPendingOperation('ADD_STOCK', updated)
    logActivity(
      'ADD_STOCK',
      `Added ${quantity} unit(s) of "${item.productName}" (new batch, expires ${expiryDate})`,
      user,
    )
    toast.success('Stock added')
    setStockTarget(null)
    setDetailTarget((prev) => (prev && prev.id === item.id ? updated : prev))
  }

  function handleAdjustStock(item: InventoryItem, quantityChange: number, reason: StockAdjustmentReason, note: string) {
    const updated = { ...adjustBatchQuantity(item, quantityChange), updatedAt: new Date().toISOString() }
    upsertInventoryItem(updated)
    syncService.addPendingOperation('ADD_STOCK', updated)

    const adjustment: StockAdjustmentRecord = {
      id: generateId('adj'),
      inventoryId: item.id,
      productName: item.productName,
      quantityChange,
      reason,
      note: note || undefined,
      createdAt: new Date().toISOString(),
      performedBy: user?.fullName ?? user?.email ?? 'Unknown',
      branchId: item.branchId ?? user?.branchId,
      branchName: item.branchName ?? user?.branchName,
    }
    addStockAdjustment(adjustment)
    syncService.addPendingOperation('STOCK_ADJUSTMENT', adjustment)
    logActivity(
      'STOCK_ADJUSTMENT',
      `${quantityChange > 0 ? '+' : ''}${quantityChange} "${item.productName}" (${ADJUSTMENT_REASONS.find((r) => r.key === reason)?.label})`,
      user,
    )
    toast.success('Stock adjustment recorded')
    setAdjustTarget(null)
    setDetailTarget((prev) => (prev && prev.id === item.id ? updated : prev))
  }

  function handlePrintBarcode(item: InventoryItem) {
    navigate('/barcode', { state: { barcode: item.barcode, productName: item.productName, price: item.sellingPrice } })
  }

  function handleDeleteProduct(item: InventoryItem) {
    if (!isAdmin) return
    removeInventoryItem(item.id)
    syncService.addPendingOperation('DELETE_PRODUCT', { id: item.id })
    logActivity('DELETE_PRODUCT', `Deleted product "${item.productName}"`, user)
    toast.success('Product deleted')
    setDeleteTarget(null)
  }

  function handleUpdatePrices(item: InventoryItem, buyingPrice: number, sellingPrice: number) {
    if (!isAdmin) return
    if (!Number.isFinite(buyingPrice) || !Number.isFinite(sellingPrice) || buyingPrice < 0 || sellingPrice < buyingPrice) {
      toast.error('Selling price cannot be lower than the buying price.')
      return
    }
    const updated = { ...item, buyingPrice, sellingPrice, updatedAt: new Date().toISOString() }
    upsertInventoryItem(updated)
    syncService.addPendingOperation('UPDATE_PRODUCT', updated)
    logActivity(
      'UPDATE_PRODUCT',
      `Updated prices for "${item.productName}" (buying: ${formatCurrency(buyingPrice)}, selling: ${formatCurrency(sellingPrice)})`,
      user,
    )
    toast.success('Product prices updated')
    setPriceTarget(null)
  }

  return (
    <DashboardLayout title="Inventory">
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          {isAdmin && (
            <div className="flex flex-wrap items-center gap-3">
              <div className="bg-app-card rounded-card shadow-card px-5 py-3 flex items-center gap-3">
                <div className="w-9 h-9 rounded-lg bg-primary-50 text-primary flex items-center justify-center">
                  <BoxIcon width={18} height={18} />
                </div>
                <div>
                  <div className="text-xs text-app-muted">Total Inventory Value</div>
                  <div className="font-bold text-app-heading">{formatCurrency(totalValue)}</div>
                </div>
              </div>
              <button
                type="button"
                onClick={handleExportInventory}
                className="flex items-center gap-2 border border-app-border-input text-app-body hover:bg-app-hover font-semibold px-4 py-2.5 rounded-lg text-sm transition-colors"
              >
                <ReportsIcon width={16} height={16} />
                Export Inventory
              </button>
            </div>
          )}
          <button
            onClick={() => setShowAdd(true)}
            className="flex items-center gap-2 bg-primary hover:bg-primary-dark text-white font-semibold px-4 py-2.5 rounded-lg text-sm transition-colors ml-auto"
          >
            <PlusIcon width={16} height={16} />
            Add Product
          </button>
        </div>

        <div className="bg-app-card rounded-card shadow-card p-4 space-y-3">
          <div className="relative">
            <SearchIcon width={16} height={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-app-faint" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search by product name or barcode..."
              className="w-full pl-9 pr-3 py-2.5 border border-app-border-input rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary"
            />
          </div>
          <div className="flex gap-2 flex-wrap">
            {(['all', 'in_stock', 'low_stock', 'expired'] as Filter[]).map((f) => (
              <button
                key={f}
                onClick={() => setFilter(f)}
                className={`px-3.5 py-1.5 rounded-lg text-sm font-medium transition-colors ${
                  filter === f ? 'bg-primary text-white' : 'bg-app-hover text-app-body hover:bg-app-hover-strong'
                }`}
              >
                {f === 'all' ? 'All' : f === 'in_stock' ? 'In Stock' : f === 'low_stock' ? 'Low Stock' : 'Expired'}
              </button>
            ))}
          </div>
        </div>

        <div className="bg-app-card rounded-card shadow-card">
            {isAdmin ? (
              <AdminInventoryTable
                items={filtered}
                onAddStock={setStockTarget}
                onAdjust={setAdjustTarget}
                onPrint={handlePrintBarcode}
                onEditPrices={setPriceTarget}
                onDelete={setDeleteTarget}
              onViewDetails={setDetailTarget}
              />
            ) : (
              <CashierInventoryTable items={filtered} onViewDetails={setDetailTarget} />
            )}
        </div>
      </div>

      <AddProductModal open={showAdd} onClose={() => setShowAdd(false)} onSubmit={handleAddProduct} branches={branches} requireBranch={isAdmin} />
      <AddStockModal item={stockTarget} onClose={() => setStockTarget(null)} onSubmit={handleAddStock} />
      <AdjustStockModal item={adjustTarget} onClose={() => setAdjustTarget(null)} onSubmit={handleAdjustStock} />
      <EditProductPricesModal item={priceTarget} onClose={() => setPriceTarget(null)} onSubmit={handleUpdatePrices} />
      <DeleteProductModal item={deleteTarget} onClose={() => setDeleteTarget(null)} onConfirm={handleDeleteProduct} />
      <ProductDetailModal
        item={detailTarget}
        sales={sales}
        isAdmin={isAdmin}
        onClose={() => setDetailTarget(null)}
        onAddStock={(item) => {
          setDetailTarget(null)
          setStockTarget(item)
        }}
        onAdjust={(item) => {
          setDetailTarget(null)
          setAdjustTarget(item)
        }}
        onPrint={handlePrintBarcode}
        onEditPrices={(item) => {
          setDetailTarget(null)
          setPriceTarget(item)
        }}
        onDelete={(item) => {
          setDetailTarget(null)
          setDeleteTarget(item)
        }}
      />
    </DashboardLayout>
  )
}

/* ------------------------------------------------------------------ */
/* Admin inventory list with product details and a single actions menu. */
/* ------------------------------------------------------------------ */

function AdminInventoryTable({
  items,
  onAddStock,
  onAdjust,
  onPrint,
  onEditPrices,
  onDelete,
  onViewDetails,
}: {
  items: InventoryItem[]
  onAddStock: (item: InventoryItem) => void
  onAdjust: (item: InventoryItem) => void
  onPrint: (item: InventoryItem) => void
  onEditPrices: (item: InventoryItem) => void
  onDelete: (item: InventoryItem) => void
  onViewDetails: (item: InventoryItem) => void
}) {
  return (
    <>
    <div className="divide-y divide-app-border md:hidden">
      {items.length === 0 ? <p className="px-4 py-10 text-center text-app-faint">No products found</p> : items.map((item) => {
        const status = statusFor(item)
        return <article key={item.id} className="flex items-center justify-between gap-3 p-4 hover:bg-app-alt/40">
          <button type="button" onClick={() => onViewDetails(item)} className="min-w-0 flex-1 text-left">
            <span className="flex items-center justify-between gap-3">
              <span className="min-w-0 font-semibold text-app-heading break-words">{item.productName}</span>
              <span className={`shrink-0 rounded-full px-2 py-1 text-xs font-semibold ${status.cls}`}>{status.label}</span>
            </span>
            <span className="mt-1 block text-xs text-app-muted">{item.branchName ?? 'Unassigned'} &middot; Stock {item.currentStock.toLocaleString()}</span>
            <span className="mt-1 block text-sm font-semibold text-primary tabular-nums">Selling {formatCurrency(item.sellingPrice)}</span>
          </button>
          <InventoryActionsMenu item={item} onAddStock={onAddStock} onAdjust={onAdjust} onPrint={onPrint} onEditPrices={onEditPrices} onDelete={onDelete} isAdmin />
        </article>
      })}
    </div>
    <div className="hidden md:block overflow-x-auto">
    <table className="w-full text-sm">
      <thead className="bg-app-alt text-app-muted">
        <tr>
          <th className="hidden xl:table-cell text-left px-4 py-3 font-semibold">Barcode</th>
          <th className="text-left px-4 py-3 font-semibold">Product</th>
          <th className="hidden xl:table-cell text-left px-4 py-3 font-semibold">Branch</th>
          <th className="hidden xl:table-cell text-right px-4 py-3 font-semibold">Buying Price</th>
          <th className="text-right px-4 py-3 font-semibold">Selling Price</th>
          <th className="text-right px-4 py-3 font-semibold">Stock</th>
          <th className="hidden lg:table-cell text-left px-4 py-3 font-semibold">Expiry</th>
          <th className="hidden lg:table-cell text-left px-4 py-3 font-semibold">Status</th>
          <th className="text-right px-4 py-3 font-semibold">Actions</th>
        </tr>
      </thead>
      <tbody>
        {items.length === 0 ? (
          <tr>
            <td colSpan={9} className="text-center px-4 py-10 text-app-faint">
              No products found
            </td>
          </tr>
        ) : (
          items.map((item, idx) => {
            const status = statusFor(item)
            return (
              <tr key={item.id} className={idx % 2 === 0 ? 'bg-app-card' : 'bg-app-alt/50'}>
                <td className="hidden xl:table-cell px-4 py-3 font-mono text-xs text-app-muted">{item.barcode}</td>
                <td className="px-4 py-3 font-medium text-app-heading">
                  <button type="button" onClick={() => onViewDetails(item)} className="text-left hover:text-primary hover:underline">{item.productName}</button>
                </td>
                <td className="hidden xl:table-cell px-4 py-3 text-app-muted">{item.branchName ?? 'Unassigned'}</td>
                <td className="hidden xl:table-cell px-4 py-3 text-right">{formatCurrency(item.buyingPrice)}</td>
                <td className="px-4 py-3 text-right">{formatCurrency(item.sellingPrice)}</td>
                <td className="px-4 py-3 text-right">{item.currentStock}</td>
                <td className="hidden lg:table-cell px-4 py-3 text-app-muted">{formatDate(item.expiryDate)}</td>
                <td className="hidden lg:table-cell px-4 py-3">
                  <span className={`px-2 py-1 rounded-full text-xs font-semibold ${status.cls}`}>{status.label}</span>
                </td>
                <td className="px-4 py-3 text-right">
                  <InventoryActionsMenu item={item} onAddStock={onAddStock} onAdjust={onAdjust} onPrint={onPrint} onEditPrices={onEditPrices} onDelete={onDelete} isAdmin />
                </td>
              </tr>
            )
          })
        )}
      </tbody>
    </table>
    </div>
    </>
  )
}

function InventoryActionsMenu({
  item,
  onAddStock,
  onAdjust,
  onPrint,
  onEditPrices,
  onDelete,
  isAdmin = false,
}: {
  item: InventoryItem
  onAddStock: (item: InventoryItem) => void
  onAdjust: (item: InventoryItem) => void
  onPrint: (item: InventoryItem) => void
  onEditPrices?: (item: InventoryItem) => void
  onDelete?: (item: InventoryItem) => void
  isAdmin?: boolean
}) {
  const [open, setOpen] = useState(false)

  function run(action: (item: InventoryItem) => void) {
    setOpen(false)
    action(item)
  }

  const actionClass = 'block w-full px-3 py-2 text-left text-sm text-app-body hover:bg-app-alt'

  return (
    <div className="relative inline-block text-left">
      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        aria-haspopup="menu"
        aria-expanded={open}
        className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-app-border bg-app-card px-3 py-2 text-sm font-semibold text-app-heading shadow-sm hover:bg-app-alt focus:outline-none focus:ring-2 focus:ring-primary"
      >
        Actions
      </button>
      {open && (
        <div role="menu" className="absolute right-0 top-full z-30 mt-1 w-48 overflow-hidden rounded-lg border border-app-border bg-app-card py-1 shadow-xl">
          <button type="button" role="menuitem" className={actionClass} onClick={() => run(onAddStock)}>Add stock</button>
          <button type="button" role="menuitem" className={actionClass} onClick={() => run(onAdjust)}>Adjust stock</button>
          <button type="button" role="menuitem" className={actionClass} onClick={() => run(onPrint)}>Print barcode</button>
          {isAdmin && onEditPrices && <button type="button" role="menuitem" className={actionClass} onClick={() => run(onEditPrices)}>Adjust prices</button>}
          {isAdmin && onDelete && <button type="button" role="menuitem" className="block w-full px-3 py-2 text-left text-sm text-danger hover:bg-red-50" onClick={() => run(onDelete)}>Delete product</button>}
        </div>
      )}
    </div>
  )
}

function DeleteProductModal({
  item,
  onClose,
  onConfirm,
}: {
  item: InventoryItem | null
  onClose: () => void
  onConfirm: (item: InventoryItem) => void
}) {
  if (!item) return null

  return (
    <Modal open={!!item} onClose={onClose} title="Delete Product">
      <div className="space-y-4">
        <div className="flex items-start gap-2 bg-red-50 text-danger text-sm rounded-lg px-3.5 py-2.5">
          <WarningIcon width={16} height={16} className="mt-0.5 shrink-0" />
          <span>
            Delete <span className="font-bold">{item.productName}</span> from inventory? This product will no longer
            be available for sale. Existing sales records will be kept.
          </span>
        </div>
        <p className="text-sm text-app-muted">This action cannot be undone.</p>
        <div className="flex gap-3">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 py-2.5 rounded-lg text-sm font-semibold bg-app-hover text-app-body hover:bg-app-hover-strong"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => onConfirm(item)}
            className="flex-1 py-2.5 rounded-lg text-sm font-semibold bg-danger text-white hover:bg-red-600"
          >
            Delete Product
          </button>
        </div>
      </div>
    </Modal>
  )
}

function EditProductPricesModal({
  item,
  onClose,
  onSubmit,
}: {
  item: InventoryItem | null
  onClose: () => void
  onSubmit: (item: InventoryItem, buyingPrice: number, sellingPrice: number) => void
}) {
  const [buyingPrice, setBuyingPrice] = useState('')
  const [sellingPrice, setSellingPrice] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    if (!item) return
    setBuyingPrice(String(item.buyingPrice))
    setSellingPrice(String(item.sellingPrice))
    setError('')
  }, [item])

  if (!item) return null

  function handleSubmit(e: FormEvent) {
    e.preventDefault()
    const buying = parseFloat(buyingPrice)
    const selling = parseFloat(sellingPrice)
    if (isNaN(buying) || buying < 0 || isNaN(selling) || selling < 0) {
      setError('Enter valid prices of zero or more.')
      return
    }
    if (selling < buying) {
      setError('Selling price cannot be lower than the buying price.')
      return
    }
    onSubmit(item!, buying, selling)
  }

  return (
    <Modal open={!!item} onClose={onClose} title="Adjust Item Prices">
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="rounded-lg bg-app-alt px-3.5 py-3">
          <div className="font-semibold text-app-heading">{item.productName}</div>
          <div className="mt-0.5 text-xs text-app-muted">Update the buying and selling price per item.</div>
        </div>

        {error && (
          <div className="flex items-center gap-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-danger">
            <WarningIcon width={16} height={16} />
            {error}
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Buying Price (per item)">
            <input
              type="number"
              min="0"
              step="0.01"
              value={buyingPrice}
              onChange={(e) => setBuyingPrice(e.target.value)}
              autoFocus
              className="w-full px-3.5 py-2.5 border border-app-border-input rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary"
            />
          </Field>
          <Field label="Selling Price (per item)">
            <input
              type="number"
              min="0"
              step="0.01"
              value={sellingPrice}
              onChange={(e) => setSellingPrice(e.target.value)}
              className="w-full px-3.5 py-2.5 border border-app-border-input rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary"
            />
          </Field>
        </div>

        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end sm:gap-3">
          <button
            type="button"
            onClick={onClose}
            className="w-full sm:w-auto px-4 py-2.5 rounded-lg text-sm font-semibold bg-app-hover text-app-body hover:bg-app-hover-strong"
          >
            Cancel
          </button>
          <button
            type="submit"
            className="w-full sm:w-auto px-4 py-2.5 rounded-lg text-sm font-semibold bg-primary text-white hover:bg-primary-dark"
          >
            Save Prices
          </button>
        </div>
      </form>
    </Modal>
  )
}

/* ------------------------------------------------------------------ */
/* Cashier table: name, price, status only - no buying price/profit    */
/* data anywhere. "View Details" opens the full exploration modal.     */
/* ------------------------------------------------------------------ */

function CashierInventoryTable({
  items,
  onViewDetails,
}: {
  items: InventoryItem[]
  onViewDetails: (item: InventoryItem) => void
}) {
  return (
    <>
    <div className="divide-y divide-app-border md:hidden">
      {items.length === 0 ? <p className="px-4 py-10 text-center text-app-faint">No products found</p> : items.map((item) => {
        const status = statusFor(item)
        return <button key={item.id} onClick={() => onViewDetails(item)} className="w-full p-4 text-left space-y-2 hover:bg-primary-50/40">
          <div className="flex items-start justify-between gap-3">
            <span className="min-w-0 font-semibold text-app-heading break-words">{item.productName}</span>
            <span className={`shrink-0 rounded-full px-2 py-1 text-xs font-semibold ${status.cls}`}>{status.label}</span>
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm text-app-muted">Selling price</span>
            <span className="text-right font-bold text-primary tabular-nums [overflow-wrap:anywhere]">{formatCurrency(item.sellingPrice)}</span>
          </div>
          <div className="text-right text-xs font-semibold text-primary">Details &rarr;</div>
        </button>
      })}
    </div>
    <div className="hidden md:block overflow-x-auto">
    <table className="w-full text-sm">
      <thead className="bg-app-alt text-app-muted">
        <tr>
          <th className="text-left px-4 py-3 font-semibold">Product</th>
          <th className="text-right px-4 py-3 font-semibold">Selling price</th>
          <th className="text-left px-4 py-3 font-semibold">Status</th>
          <th className="text-right px-4 py-3 font-semibold"></th>
        </tr>
      </thead>
      <tbody>
        {items.length === 0 ? (
          <tr>
            <td colSpan={4} className="text-center px-4 py-10 text-app-faint">
              No products found
            </td>
          </tr>
        ) : (
          items.map((item, idx) => {
            const status = statusFor(item)
            return (
              <tr
                key={item.id}
                onClick={() => onViewDetails(item)}
                className={`cursor-pointer hover:bg-primary-50/40 transition-colors ${idx % 2 === 0 ? 'bg-app-card' : 'bg-app-alt/50'}`}
              >
                <td className="px-4 py-3 font-medium text-app-heading">{item.productName}</td>
                <td className="px-4 py-3 text-right font-semibold text-primary">{formatCurrency(item.sellingPrice)}</td>
                <td className="px-4 py-3">
                  <span className={`px-2 py-1 rounded-full text-xs font-semibold ${status.cls}`}>{status.label}</span>
                </td>
                <td className="px-4 py-3 text-right text-primary text-xs font-semibold">Details &rarr;</td>
              </tr>
            )
          })
        )}
      </tbody>
    </table>
    </div>
    </>
  )
}

/* ------------------------------------------------------------------ */
/* Product detail modal is shared by both roles; buying price and its  */
/* edit action appear only for administrators.                         */
/* ------------------------------------------------------------------ */

function ProductDetailModal({
  item,
  sales,
  onClose,
  onAddStock,
  onAdjust,
  onPrint,
  isAdmin,
  onEditPrices,
  onDelete,
}: {
  item: InventoryItem | null
  sales: SaleRecord[]
  onClose: () => void
  onAddStock: (item: InventoryItem) => void
  onAdjust: (item: InventoryItem) => void
  onPrint: (item: InventoryItem) => void
  isAdmin: boolean
  onEditPrices: (item: InventoryItem) => void
  onDelete: (item: InventoryItem) => void
}) {
  const history = useMemo(() => {
    if (!item) return []
    const rows: { transactionId: string; quantity: number; date: string }[] = []
    for (const sale of sales) {
      for (const line of sale.items) {
        if (line.inventoryId === item.id) {
          rows.push({ transactionId: sale.transactionId, quantity: line.quantity, date: sale.createdAt })
        }
      }
    }
    return rows.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()).slice(0, 20)
  }, [item, sales])

  if (!item) return null
  const status = statusFor(item)
  const batches = ensureBatches(item)
  const batchCounts = getBatchStatusCounts(batches)
  const sortedBatches = [...batches].sort((a, b) => new Date(a.expiryDate).getTime() - new Date(b.expiryDate).getTime())

  return (
    <Modal open={!!item} onClose={onClose} title={item.productName} maxWidth="max-w-lg">
      <div className="space-y-5">
        <div className="grid grid-cols-2 gap-3 text-sm">
          {isAdmin && <div className="bg-app-alt rounded-lg p-3">
            <div className="text-app-faint text-xs">Buying Price</div>
            <div className="font-bold text-app-heading tabular-nums">{formatCurrency(item.buyingPrice)}</div>
          </div>}
          <div className="bg-app-alt rounded-lg p-3">
            <div className="text-app-faint text-xs">Selling Price</div>
            <div className="font-bold text-primary tabular-nums">{formatCurrency(item.sellingPrice)}</div>
          </div>
          <div className="bg-app-alt rounded-lg p-3">
            <div className="text-app-faint text-xs">Sellable Stock</div>
            <div className="font-bold text-app-heading">{item.currentStock}</div>
          </div>
          <div className="bg-app-alt rounded-lg p-3">
            <div className="text-app-faint text-xs">Next Expiry</div>
            <div className="font-bold text-app-heading">{formatDate(item.expiryDate)}</div>
          </div>
          <div className="bg-app-alt rounded-lg p-3">
            <div className="text-app-faint text-xs">Overall Status</div>
            <span className={`inline-block mt-0.5 px-2 py-0.5 rounded-full text-xs font-semibold ${status.cls}`}>
              {status.label}
            </span>
          </div>
        </div>

        {/* Inventory status breakdown by batch - a product can have some
            stock in each category simultaneously (e.g. an older batch
            expiring soon while a newer delivery is still fresh). */}
        <div>
          <h3 className="text-sm font-bold text-app-heading mb-2">Inventory Status</h3>
          <div className="grid grid-cols-3 gap-2 text-center">
            <div className="bg-green-50 rounded-lg p-3">
              <div className="text-2xl font-bold text-primary">{batchCounts.inStock}</div>
              <div className="text-xs text-app-muted mt-0.5">In Stock</div>
            </div>
            <div className="bg-amber-50 rounded-lg p-3">
              <div className="text-2xl font-bold text-warning">{batchCounts.expiringSoon}</div>
              <div className="text-xs text-app-muted mt-0.5">Expiring soon</div>
            </div>
            <div className="bg-red-50 rounded-lg p-3">
              <div className="text-2xl font-bold text-danger">{batchCounts.expired}</div>
              <div className="text-xs text-app-muted mt-0.5">Expired</div>
            </div>
          </div>
          {batchCounts.expired > 0 && (
            <p className="text-xs text-danger mt-2">
              Expired stock won't be sold at checkout - use "Adjust" to write it off once confirmed.
            </p>
          )}
        </div>

        {sortedBatches.length > 1 && (
          <div>
            <h3 className="text-sm font-bold text-app-heading mb-2">Batches (oldest-expiring first)</h3>
            <div className="border border-app-border rounded-lg divide-y divide-app-border max-h-40 overflow-y-auto">
              {sortedBatches.map((b) => (
                <div key={b.id} className="flex justify-between px-3 py-2 text-sm">
                  <span className="text-app-body">{b.quantity} units</span>
                  <span
                    className={
                      isExpired(b.expiryDate) ? 'text-danger' : isExpiringSoon(b.expiryDate) ? 'text-warning' : 'text-app-muted'
                    }
                  >
                    {formatDate(b.expiryDate)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="flex justify-end">
          <InventoryActionsMenu item={item} onAddStock={onAddStock} onAdjust={onAdjust} onPrint={onPrint} isAdmin={isAdmin} onEditPrices={onEditPrices} onDelete={onDelete} />
        </div>

        <div>
          <div className="flex items-center gap-2 mb-2">
            <ReportsIcon width={14} height={14} className="text-app-muted" />
            <h3 className="text-sm font-bold text-app-heading">Recent sales history</h3>
          </div>
          {history.length === 0 ? (
            <p className="text-sm text-app-faint text-center py-6">No sales recorded for this product yet</p>
          ) : (
            <div className="border border-app-border rounded-lg divide-y divide-app-border max-h-56 overflow-y-auto">
              {history.map((h, i) => (
                <div key={i} className="flex justify-between px-3 py-2 text-sm">
                  <span className="font-mono text-xs text-app-muted">{h.transactionId}</span>
                  <span className="text-app-body">{h.quantity} sold</span>
                  <span className="text-xs text-app-faint">{formatDateTime(h.date)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Modal>
  )
}

function AddProductModal({
  open,
  onClose,
  onSubmit,
  branches,
  requireBranch,
}: {
  open: boolean
  onClose: () => void
  onSubmit: (data: { productName: string; buyingPrice: number; sellingPrice: number; quantity: number; expiryDate: string; branchId?: string; branchName?: string }) => void
  branches: Branch[]
  requireBranch: boolean
}) {
  const [productName, setProductName] = useState('')
  const [pricingMode, setPricingMode] = useState<'per_unit' | 'bulk'>('per_unit')
  const [buyingPrice, setBuyingPrice] = useState('')
  const [bulkTotalCost, setBulkTotalCost] = useState('')
  const [bulkUnitCount, setBulkUnitCount] = useState('')
  const [sellingPrice, setSellingPrice] = useState('')
  const [quantity, setQuantity] = useState('')
  const [expiryDate, setExpiryDate] = useState('')
  const [branchId, setBranchId] = useState('')
  const [error, setError] = useState('')

  // When buying in bulk (a carton/case), the buying price per unit is
  // derived automatically: total amount paid for the carton divided by
  // how many individual items it contains. The selling price is still
  // set per unit, same as normal.
  const bulkComputedUnitCost = useMemo(() => {
    const total = parseFloat(bulkTotalCost)
    const count = parseInt(bulkUnitCount, 10)
    if (isNaN(total) || isNaN(count) || count <= 0) return null
    return total / count
  }, [bulkTotalCost, bulkUnitCount])

  function reset() {
    setProductName('')
    setPricingMode('per_unit')
    setBuyingPrice('')
    setBulkTotalCost('')
    setBulkUnitCount('')
    setSellingPrice('')
    setQuantity('')
    setExpiryDate('')
    setBranchId('')
    setError('')
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault()
    const bp = pricingMode === 'bulk' ? bulkComputedUnitCost : parseFloat(buyingPrice)
    const sp = parseFloat(sellingPrice)
    // In bulk mode, quantity is the same as the number of units in the
    // carton - no need to make the cashier enter it twice.
    const qty = pricingMode === 'bulk' ? parseInt(bulkUnitCount, 10) : parseInt(quantity, 10)

    if (!productName.trim() || bp === null || bp === undefined || isNaN(bp) || isNaN(sp) || isNaN(qty) || !expiryDate || (requireBranch && !branchId)) {
      setError('Please fill in all fields with valid values.')
      return
    }
    if (bp < 0 || sp < bp) {
      setError('Selling price should not be lower than the buying price per unit.')
      return
    }
    const branch = branches.find((item) => item.id === branchId)
    onSubmit({ productName: productName.trim(), buyingPrice: bp, sellingPrice: sp, quantity: qty, expiryDate, branchId: branch?.id, branchName: branch?.name })
    reset()
  }

  return (
    <Modal
      open={open}
      onClose={() => {
        reset()
        onClose()
      }}
      title="Add Product"
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        {error && (
          <div className="flex items-center gap-2 bg-red-50 text-danger text-sm rounded-lg px-3 py-2">
            <WarningIcon width={16} height={16} />
            {error}
          </div>
        )}
        <Field label="Product Name">
          <input
            value={productName}
            onChange={(e) => setProductName(e.target.value)}
            className="w-full px-3.5 py-2.5 border border-app-border-input rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary"
            placeholder="e.g. Rice 5kg"
          />
        </Field>

        {requireBranch && (
          <Field label="Add product to branch">
            <select
              value={branchId}
              onChange={(e) => setBranchId(e.target.value)}
              className="w-full px-3.5 py-2.5 border border-app-border-input rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary"
            >
              <option value="">Select a branch</option>
              {branches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
            </select>
            {branches.length === 0 && <p className="mt-1 text-xs text-danger">Create a branch before adding inventory.</p>}
          </Field>
        )}

        <div>
          <label className="block text-sm font-medium text-app-body mb-2">How was this priced?</label>
          <div className="grid grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => setPricingMode('per_unit')}
              className={`py-2.5 rounded-lg text-sm font-semibold border-2 transition-colors ${
                pricingMode === 'per_unit' ? 'border-primary bg-primary-50 text-primary' : 'border-app-border text-app-muted'
              }`}
            >
              Priced per item
            </button>
            <button
              type="button"
              onClick={() => setPricingMode('bulk')}
              className={`py-2.5 rounded-lg text-sm font-semibold border-2 transition-colors ${
                pricingMode === 'bulk' ? 'border-primary bg-primary-50 text-primary' : 'border-app-border text-app-muted'
              }`}
            >
              Bought as a carton/case
            </button>
          </div>
        </div>

        {pricingMode === 'per_unit' ? (
          <div className="grid grid-cols-2 gap-3">
            <Field label="Buying Price (per item)">
              <input
                type="number"
                value={buyingPrice}
                onChange={(e) => setBuyingPrice(e.target.value)}
                className="w-full px-3.5 py-2.5 border border-app-border-input rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary"
                placeholder="0"
              />
            </Field>
            <Field label="Selling Price (per item)">
              <input
                type="number"
                value={sellingPrice}
                onChange={(e) => setSellingPrice(e.target.value)}
                className="w-full px-3.5 py-2.5 border border-app-border-input rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary"
                placeholder="0"
              />
            </Field>
          </div>
        ) : (
          <div className="space-y-3 bg-app-alt rounded-lg p-3.5">
            <div className="grid grid-cols-2 gap-3">
              <Field label="Total amount paid for the carton">
                <input
                  type="number"
                  value={bulkTotalCost}
                  onChange={(e) => setBulkTotalCost(e.target.value)}
                  className="w-full px-3.5 py-2.5 border border-app-border-input rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary"
                  placeholder="e.g. 60000"
                />
              </Field>
              <Field label="Number of items in the carton">
                <input
                  type="number"
                  value={bulkUnitCount}
                  onChange={(e) => setBulkUnitCount(e.target.value)}
                  className="w-full px-3.5 py-2.5 border border-app-border-input rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary"
                  placeholder="e.g. 24"
                />
              </Field>
            </div>
            {bulkComputedUnitCost !== null && (
              <div className="text-sm text-app-body">
                Buying price per item:{' '}
                <span className="font-bold text-app-heading">{formatCurrency(bulkComputedUnitCost)}</span>
              </div>
            )}
            <Field label="Selling Price (per item)">
              <input
                type="number"
                value={sellingPrice}
                onChange={(e) => setSellingPrice(e.target.value)}
                className="w-full px-3.5 py-2.5 border border-app-border-input rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary"
                placeholder="0"
              />
            </Field>
          </div>
        )}

        {pricingMode === 'per_unit' && (
          <Field label="Quantity">
            <input
              type="number"
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
              className="w-full px-3.5 py-2.5 border border-app-border-input rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary"
              placeholder="0"
            />
          </Field>
        )}
        <Field label="Expiry Date">
          <input
            type="date"
            value={expiryDate}
            onChange={(e) => setExpiryDate(e.target.value)}
            className="w-full px-3.5 py-2.5 border border-app-border-input rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary"
          />
        </Field>

        <p className="text-xs text-app-faint">A barcode will be generated automatically.</p>
        <button
          type="submit"
          className="w-full bg-primary hover:bg-primary-dark text-white font-semibold py-2.5 rounded-lg transition-colors"
        >
          Save Product
        </button>
      </form>
    </Modal>
  )
}

function AddStockModal({
  item,
  onClose,
  onSubmit,
}: {
  item: InventoryItem | null
  onClose: () => void
  onSubmit: (item: InventoryItem, quantity: number, expiryDate: string, buyingPrice: number) => void
}) {
  const [quantity, setQuantity] = useState('')
  const [expiryDate, setExpiryDate] = useState('')
  const [buyingPrice, setBuyingPrice] = useState('')
  const [error, setError] = useState('')

  if (!item) return null

  function reset() {
    setQuantity('')
    setExpiryDate('')
    setBuyingPrice('')
    setError('')
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault()
    const qty = parseInt(quantity, 10)
    const price = parseFloat(buyingPrice)
    if (isNaN(qty) || qty <= 0) {
      setError('Enter a valid quantity.')
      return
    }
    if (isNaN(price) || price < 0) {
      setError('Enter a valid buying price for this delivery.')
      return
    }
    if (!expiryDate) {
      setError('Enter the expiry date for this new stock.')
      return
    }
    onSubmit(item!, qty, expiryDate, price)
    reset()
  }

  return (
    <Modal
      open={!!item}
      onClose={() => {
        reset()
        onClose()
      }}
      title={`Add Stock - ${item.productName}`}
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        {error && (
          <div className="flex items-center gap-2 bg-red-50 text-danger text-sm rounded-lg px-3 py-2">
            <WarningIcon width={16} height={16} />
            {error}
          </div>
        )}
        <div className="bg-app-alt rounded-lg p-3 text-sm text-app-body">
          Current sellable stock: <span className="font-bold text-app-heading">{item.currentStock}</span>
        </div>
        <p className="text-xs text-app-faint -mt-2">
          This delivery is tracked as its own batch, so it sells after any older stock still in date
          (first-expire-first-out).
        </p>
        <Field label="Quantity to add">
          <input
            type="number"
            value={quantity}
            onChange={(e) => setQuantity(e.target.value)}
            autoFocus
            className="w-full px-3.5 py-2.5 border border-app-border-input rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary"
            placeholder="0"
          />
        </Field>
        <Field label="Buying price (per unit, this delivery)">
          <input
            type="number"
            value={buyingPrice}
            onChange={(e) => setBuyingPrice(e.target.value)}
            className="w-full px-3.5 py-2.5 border border-app-border-input rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary"
            placeholder={String(item.buyingPrice || 0)}
          />
        </Field>
        <Field label="Expiry date (this delivery)">
          <input
            type="date"
            value={expiryDate}
            onChange={(e) => setExpiryDate(e.target.value)}
            className="w-full px-3.5 py-2.5 border border-app-border-input rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary"
          />
        </Field>
        <button
          type="submit"
          className="w-full bg-primary hover:bg-primary-dark text-white font-semibold py-2.5 rounded-lg transition-colors"
        >
          Add Stock
        </button>
      </form>
    </Modal>
  )
}

function AdjustStockModal({
  item,
  onClose,
  onSubmit,
}: {
  item: InventoryItem | null
  onClose: () => void
  onSubmit: (item: InventoryItem, quantityChange: number, reason: StockAdjustmentReason, note: string) => void
}) {
  const [direction, setDirection] = useState<'decrease' | 'increase'>('decrease')
  const [quantity, setQuantity] = useState('')
  const [reason, setReason] = useState<StockAdjustmentReason>('damage')
  const [note, setNote] = useState('')
  const [error, setError] = useState('')

  if (!item) return null
  const totalPhysicalStock = item.currentStock + (item.expiredQuantity ?? 0)

  function reset() {
    setQuantity('')
    setNote('')
    setDirection('decrease')
    setReason('damage')
    setError('')
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault()
    const qty = parseInt(quantity, 10)
    if (isNaN(qty) || qty <= 0) {
      setError('Enter a valid quantity.')
      return
    }
    const change = direction === 'decrease' ? -qty : qty
    if (direction === 'decrease' && qty > totalPhysicalStock) {
      setError(`Cannot remove more than the total stock on hand (${totalPhysicalStock}).`)
      return
    }
    onSubmit(item!, change, reason, note)
    reset()
  }

  return (
    <Modal
      open={!!item}
      onClose={() => {
        reset()
        onClose()
      }}
      title={`Adjust Stock - ${item.productName}`}
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        {error && (
          <div className="flex items-center gap-2 bg-red-50 text-danger text-sm rounded-lg px-3 py-2">
            <WarningIcon width={16} height={16} />
            {error}
          </div>
        )}
        <div className="bg-app-alt rounded-lg p-3 text-sm text-app-body">
          Sellable stock: <span className="font-bold text-app-heading">{item.currentStock}</span>
          {(item.expiredQuantity ?? 0) > 0 && (
            <span className="text-danger"> &middot; {item.expiredQuantity} expired (not sellable)</span>
          )}
        </div>
        <div className="grid grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => setDirection('decrease')}
            className={`py-2.5 rounded-lg text-sm font-semibold border-2 transition-colors ${
              direction === 'decrease' ? 'border-danger bg-red-50 text-danger' : 'border-app-border text-app-muted'
            }`}
          >
            Remove stock
          </button>
          <button
            type="button"
            onClick={() => setDirection('increase')}
            className={`py-2.5 rounded-lg text-sm font-semibold border-2 transition-colors ${
              direction === 'increase' ? 'border-primary bg-primary-50 text-primary' : 'border-app-border text-app-muted'
            }`}
          >
            Correct upward
          </button>
        </div>
        <Field label="Quantity">
          <input
            type="number"
            value={quantity}
            onChange={(e) => setQuantity(e.target.value)}
            autoFocus
            className="w-full px-3.5 py-2.5 border border-app-border-input rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary"
            placeholder="0"
          />
        </Field>
        <Field label="Reason">
          <select
            value={reason}
            onChange={(e) => setReason(e.target.value as StockAdjustmentReason)}
            className="w-full px-3.5 py-2.5 border border-app-border-input rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary"
          >
            {ADJUSTMENT_REASONS.map((r) => (
              <option key={r.key} value={r.key}>
                {r.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Note (optional)">
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={2}
            className="w-full px-3.5 py-2.5 border border-app-border-input rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary"
          />
        </Field>
        <button
          type="submit"
          className="w-full bg-gray-800 hover:bg-gray-700 text-white font-semibold py-2.5 rounded-lg transition-colors"
        >
          Record adjustment
        </button>
      </form>
    </Modal>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <label className="block text-sm font-medium text-app-body mb-1">{label}</label>
      {children}
    </div>
  )
}
