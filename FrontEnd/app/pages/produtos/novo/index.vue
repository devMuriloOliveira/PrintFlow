<script setup lang="ts">
import { calculatePricing } from '../../../utils/pricing.js'
const { products, printers, filaments, settings, createProduct, updateItem, uploadProductPrintFile, uploadProductImage } = useAppData()
const { notify } = useUi()
const subscription = useSubscriptionAccess()
const router = useRouter()
const route = useRoute()
const saving = ref(false)
const errors = reactive<Record<string, string>>({})
const editingId = computed(() => String(route.query.id || ''))
const isEditing = computed(() => Boolean(editingId.value))
const hydratedFor = ref('')
const selectedPrintFile = ref<File | null>(null)
const selectedImageFile = ref<File | null>(null)
const imagePreviewUrl = ref('')
const recipeEnabled = ref(false)
const recipeOrigin = ref<any>(null)
const manuallyEditedRecipeFields = ref(new Set<string>())
const allowedPrintFileFormats = new Set(['3mf', 'gcode', 'bgcode'])
const form = reactive({ name: '', sku: '', category: 'Decoração', description: '', status: 'Ativo', thumb: 'vase', printerId: '', filamentId: '', weight: 0, wastePercent: 0, failurePercent: 0, hours: 0, minutes: 0, unitsPerRun: 1, layer: 0.2, infill: 15, dimensions: '', printFileName: '', printFileFormat: '', printFileHash: '', printFileSizeBytes: 0, printFileStorageKey: '', plateIndex: '' as number | string, plateOptions: [] as Array<{ index: number; name: string }>, plateInventoryHash: '', nozzleMm: 0.4, bedTemperature: 60, nozzleTemperature: 205, support: false, scalePercent: 100, allowedMaterials: 'PLA', validationStatus: 'needs_validation', validationMessage: '', packaging: 0, materials: 0, labor: 0, setupMinutes: 0, postProcessingMinutes: 0, packagingMinutes: 0, laborRatePerHour: 0, printerPurchasePrice: 0, printerLifespanHours: 5000, machineMaintenancePerHour: 0, minimumPrice: 0, energy: true, shopeeFee: 0, otherMarketplaceFee: 0, marketplaceFee: 0, taxPercent: 0, otherCosts: 0, price: 0, desiredMargin: 40 })
const hasPrintRecipe = computed(() => Boolean(selectedPrintFile.value || form.printFileName.trim() || form.printFileStorageKey.trim()))
const hasStoredRecipeSettings = (product: any) => {
  const profile = product.printProfile || {}
  const compatibility = product.compatibility || {}
  return Boolean(
    product.dimensions?.trim() ||
    Number(product.layer) > 0 ||
    Number(product.infill) > 0 ||
    Number(profile.layerHeightMm) > 0 ||
    Number(profile.infillPercent) > 0 ||
    Number(profile.nozzleTemperature) > 0 ||
    Number(profile.bedTemperature) > 0 ||
    (Number(profile.plateIndex) > 0 && Boolean(product.printFileHash) && profile.plateInventoryHash === product.printFileHash) ||
    (Array.isArray(profile.plateOptions) && profile.plateOptions.length > 0 && Boolean(product.printFileHash) && profile.plateInventoryHash === product.printFileHash) ||
    typeof profile.support === 'boolean' ||
    Number(compatibility.nozzleMm) > 0 ||
    (Array.isArray(compatibility.materials) && compatibility.materials.length > 0) ||
    (Number(profile.scalePercent) > 0 && Number(profile.scalePercent) !== 100)
  )
}
const hasRecipeDataForSave = () => recipeEnabled.value && Boolean(
  hasPrintRecipe.value ||
  Number(form.plateIndex) > 0 ||
  (Array.isArray(form.plateOptions) && form.plateOptions.length > 0) ||
  form.dimensions.trim() ||
  Number(form.layer) > 0 ||
  Number(form.infill) > 0 ||
  Number(form.nozzleMm) > 0 ||
  Number(form.bedTemperature) > 0 ||
  Number(form.nozzleTemperature) > 0 ||
  (Number(form.scalePercent) > 0 && Number(form.scalePercent) !== 100) ||
  String(form.allowedMaterials || '').trim() ||
  form.support != null
)
const recipeFieldHasValue = (field: string, value: unknown) => {
  if (field === 'support') return typeof value === 'boolean'
  if (field === 'scalePercent') return Number(value) > 0 && Number(value) !== 100
  if (field === 'materials') return Array.isArray(value) ? value.length > 0 : Boolean(String(value || '').trim())
  if (field === 'dimensions') return Boolean(String(value || '').trim())
  return value != null && Number(value) > 0
}
const recipeFieldOrigin = (field: string, value: unknown, origin: any, fileHash: string, hasFile: boolean, editedManually = false) => {
  if (!recipeFieldHasValue(field, value)) return 'Não informado'
  if (editedManually || origin?.manualFields?.includes(field)) return 'Informado manualmente'
  if (!hasFile) return 'Informado manualmente'
  if (!fileHash) return 'Aguardando extração'
  if (!origin || origin.fileHash !== fileHash) return 'Origem não registrada'
  if (!Object.hasOwn(origin.extracted || {}, field)) return 'Origem não registrada'
  const extractedValue = origin.extracted[field]
  const normalizedValue = field === 'materials' && typeof value === 'string'
    ? value.split(',').map((item) => item.trim()).filter(Boolean)
    : value
  return JSON.stringify(normalizedValue) === JSON.stringify(extractedValue)
    ? 'Valor do arquivo'
    : 'Alterado manualmente'
}
const buildRecipeOrigin = (current: any, values: Record<string, unknown>, hasFile: boolean, fileHash: string, editedFields: string[]) => {
  const fileMatches = Boolean(hasFile && fileHash && current?.fileHash === fileHash)
  const manualFields = new Set<string>(Array.isArray(current?.manualFields) ? current.manualFields : [])
  const extracted = fileMatches ? { ...(current?.extracted || {}) } : {}
  const fieldValues: Record<string, unknown> = {
    dimensions: values.dimensions,
    layerHeightMm: values.layer,
    infillPercent: values.infill,
    nozzleMm: values.nozzleMm,
    nozzleTemperature: values.nozzleTemperature,
    bedTemperature: values.bedTemperature,
    support: values.support,
    scalePercent: values.scalePercent,
    materials: values.allowedMaterials
  }
  for (const field of Object.keys(fieldValues)) {
    if (!recipeFieldHasValue(field, fieldValues[field])) manualFields.delete(field)
  }
  if (!hasFile) {
    for (const [field, value] of Object.entries(fieldValues)) {
      if (recipeFieldHasValue(field, value)) manualFields.add(field)
    }
  }
  for (const field of editedFields) {
    if (recipeFieldHasValue(field, fieldValues[field])) manualFields.add(field)
  }
  return {
    fileHash: fileMatches ? current.fileHash : '',
    format: fileMatches ? current.format : '',
    extracted,
    manualFields: [...manualFields].sort()
  }
}
const recipeFieldLabel = (field: string, value: unknown) => recipeFieldOrigin(
  field,
  value,
  recipeOrigin.value,
  form.printFileHash,
  hasPrintRecipe.value,
  manuallyEditedRecipeFields.value.has(field)
)
const markRecipeFieldManual = (field: string) => {
  manuallyEditedRecipeFields.value = new Set([...manuallyEditedRecipeFields.value, field])
  if (form.validationStatus === 'validated') {
    form.validationStatus = 'needs_validation'
    form.validationMessage = 'Parâmetros alterados manualmente; revise e valide novamente.'
  }
}
const buildRecipePayload = (saveRecipe: boolean, allowedMaterials: string[], source: any = null) => {
  if (!saveRecipe) {
    return {
      layer: 0,
      infill: 0,
      dimensions: '',
      printFileName: '',
      printFileFormat: '',
      printFileHash: '',
      printFileSizeBytes: 0,
      printFileStorageKey: '',
      printProfile: {},
      compatibility: {},
      validationStatus: 'needs_validation',
      validationMessage: 'Produto cadastrado sem receita de impressão.'
    }
  }
  return {
    layer: Number(form.layer) || 0,
    infill: Number(form.infill) || 0,
    dimensions: form.dimensions,
    printFileName: form.printFileName,
    printFileFormat: form.printFileFormat,
    printFileHash: form.printFileHash,
    printFileSizeBytes: form.printFileSizeBytes,
    printFileStorageKey: form.printFileStorageKey,
    printProfile: {
      ...(Number(form.layer) > 0 ? { layerHeightMm: Number(form.layer) } : {}),
      ...(Number(form.infill) > 0 ? { infillPercent: Number(form.infill) } : {}),
      ...(Number(form.nozzleTemperature) > 0 ? { nozzleTemperature: Number(form.nozzleTemperature) } : {}),
      ...(Number(form.bedTemperature) > 0 ? { bedTemperature: Number(form.bedTemperature) } : {}),
      ...(form.support == null ? {} : { support: form.support }),
      ...(Number(form.scalePercent) > 0 && Number(form.scalePercent) !== 100 ? { scalePercent: Number(form.scalePercent) } : {}),
      ...(Array.isArray(form.plateOptions) && form.plateOptions.length ? { plateOptions: form.plateOptions, plateInventoryHash: form.plateInventoryHash || form.printFileHash } : {}),
      ...(Number.isSafeInteger(Number(form.plateIndex)) && Number(form.plateIndex) > 0
        ? { plateIndex: Number(form.plateIndex), plateInventoryHash: form.plateInventoryHash || form.printFileHash }
        : {}),
      ...(source ? { recipeOrigin: source } : {})
    },
    compatibility: { materials: allowedMaterials, ...(Number(form.nozzleMm) > 0 ? { nozzleMm: Number(form.nozzleMm) } : {}) },
    validationStatus: form.validationStatus,
    validationMessage: form.validationMessage
  }
}
const selectedPrinter = computed(() => printers.value.find((printer) => printer.id === form.printerId))
const selectedFilament = computed(() => filaments.value.find((filament) => filament.id === form.filamentId))
const kwhCost = computed(() => Number(settings.value?.kwh || 0.68))
const financialDefaults = computed(() => (settings.value?.preferences || {}) as Record<string, unknown>)
const fixedCostPerUnit = computed(() => {
  const fixed = Number(financialDefaults.value.monthlyFixedCost || 0)
  const planned = Number(financialDefaults.value.plannedMonthlyUnits || 0)
  return planned > 0 ? fixed / planned : 0
})
const unitsPerRun = computed(() => Math.max(1, Math.floor(Number(form.unitsPerRun || 1))))
const batchProductionMinutes = computed(() => Number(form.hours || 0) * 60 + Number(form.minutes || 0))
const unitProductionMinutes = computed(() => batchProductionMinutes.value / unitsPerRun.value)
const pricing = computed(() => calculatePricing({ pricePerKg: selectedFilament.value?.initial ? Number(selectedFilament.value.cost || 0) / Number(selectedFilament.value.initial) * 1000 : 0, weight: form.weight, wastePercent: form.wastePercent, failurePercent: form.failurePercent, hours: 0, minutes: unitProductionMinutes.value, energyEnabled: form.energy && Boolean(selectedPrinter.value), energyRate: kwhCost.value, watts: selectedPrinter.value?.power || 0, fixedCostPerUnit: fixedCostPerUnit.value, packaging: form.packaging, materials: form.materials, labor: form.labor, setupMinutes: Number(form.setupMinutes || 0) / unitsPerRun.value, postProcessingMinutes: Number(form.postProcessingMinutes || 0) / unitsPerRun.value, packagingMinutes: form.packagingMinutes, laborRatePerHour: form.laborRatePerHour, printerPurchasePrice: form.printerPurchasePrice, printerLifespanHours: form.printerLifespanHours, machineMaintenancePerHour: form.machineMaintenancePerHour, minimumPrice: form.minimumPrice, quantity: unitsPerRun.value, otherCosts: form.otherCosts, marketplaceFee: Number(form.shopeeFee || 0) + Number(form.otherMarketplaceFee || 0) + Number(form.marketplaceFee || 0), taxPercent: form.taxPercent, desiredMargin: form.desiredMargin, salePrice: form.price }))
const filamentCost = computed(() => pricing.value.materialCost)
const energyCost = computed(() => pricing.value.energyCost)
const shopeeCost = computed(() => form.price * form.shopeeFee / 100)
const otherMarketplaceCost = computed(() => form.price * form.otherMarketplaceFee / 100)
const marketplaceCost = computed(() => form.price * form.marketplaceFee / 100)
const taxCost = computed(() => form.price * form.taxPercent / 100)
const totalCost = computed(() => Number(form.price || 0) > 0 ? pricing.value.totalCost : pricing.value.baseCost)
const profit = computed(() => Number(form.price || 0) > 0 ? Number(form.price) - totalCost.value : 0)
const margin = computed(() => Number(form.price || 0) > 0 ? profit.value / Number(form.price) * 100 : 0)
const costBreakdown = computed(() => ({
  materialWeight: Number(form.weight || 0),
  wastePercent: Number(form.wastePercent || 0),
  failurePercent: Number(form.failurePercent || 0),
  materialName: selectedFilament.value?.name || '',
  materialCost: filamentCost.value,
  packagingCost: Number(form.packaging || 0),
  productionTimeMinutes: unitProductionMinutes.value,
  batchProductionTimeMinutes: batchProductionMinutes.value,
  unitsPerRun: unitsPerRun.value,
  batchQuantity: unitsPerRun.value,
  energyEnabled: form.energy,
  energyCost: energyCost.value,
  fixedCostPerUnit: fixedCostPerUnit.value,
  monthlyFixedCost: Number(financialDefaults.value.monthlyFixedCost || 0),
  plannedMonthlyUnits: Number(financialDefaults.value.plannedMonthlyUnits || 0),
  additionalMaterialsCost: Number(form.materials || 0),
  laborCost: Number(form.labor || 0),
  stagedLaborCost: pricing.value.stagedLaborCost,
  laborMinutes: pricing.value.laborMinutes,
  setupMinutes: Number(form.setupMinutes || 0),
  postProcessingMinutes: Number(form.postProcessingMinutes || 0),
  packagingMinutes: Number(form.packagingMinutes || 0),
  laborRatePerHour: Number(form.laborRatePerHour || 0),
  machineCost: pricing.value.machineCost,
  machineHourlyCost: pricing.value.machineHourlyCost,
  printerPurchasePrice: Number(form.printerPurchasePrice || 0),
  printerLifespanHours: Number(form.printerLifespanHours || 0),
  machineMaintenancePerHour: Number(form.machineMaintenancePerHour || 0),
  failureCost: pricing.value.failureCost,
  quantity: unitsPerRun.value,
  minimumPrice: Number(form.minimumPrice || 0),
  otherCosts: Number(form.otherCosts || 0),
  shopeeFeePercent: Number(form.shopeeFee || 0),
  shopeeFeeCost: shopeeCost.value,
  otherMarketplaceFeePercent: Number(form.otherMarketplaceFee || 0),
  otherMarketplaceFeeCost: otherMarketplaceCost.value,
  additionalFeePercent: Number(form.marketplaceFee || 0),
  additionalFeeCost: marketplaceCost.value,
  taxPercent: Number(form.taxPercent || 0),
  taxCost: taxCost.value,
  totalCost: totalCost.value,
  salePrice: Number(form.price || 0),
  profit: profit.value,
  margin: margin.value
}))
const splitTime = (value = '') => {
  const hours = Number(value.match(/(\d+(?:[.,]\d+)?)\s*h/i)?.[1]?.replace(',', '.') || 0)
  const minutes = Number(value.match(/(\d+(?:[.,]\d+)?)\s*m/i)?.[1]?.replace(',', '.') || 0)
  return { hours, minutes }
}
const parseDimensions = (value: string) => {
  const parts = String(value || '').replace(/,/g, '.').match(/\d+(?:\.\d+)?/g)?.map(Number).filter((item) => Number.isFinite(item) && item > 0) || []
  return parts.length >= 3 ? { x: parts[0], y: parts[1], z: parts[2] } : null
}
const handleImageSelect = (event: Event) => {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 5 * 1024 * 1024) {
    input.value = ''
    notify('Use uma foto JPG, PNG ou WEBP de até 5 MB.', 'info')
    return
  }
  if (imagePreviewUrl.value) URL.revokeObjectURL(imagePreviewUrl.value)
  selectedImageFile.value = file
  imagePreviewUrl.value = URL.createObjectURL(file)
}
const handlePrintFileSelect = (event: Event) => {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  const format = file.name.split('.').pop()?.toLowerCase() || ''
  if (!allowedPrintFileFormats.has(format)) {
    selectedPrintFile.value = null
    input.value = ''
    notify('Formato não permitido. Use 3MF, G-code ou BGCODE para impressão automática.', 'info')
    return
  }
  selectedPrintFile.value = file
  form.plateIndex = ''
  form.plateOptions = []
  form.plateInventoryHash = ''
  if (!recipeEnabled.value) clearUnknownRecipeValues()
  recipeEnabled.value = true
  form.printFileName = file.name
  form.printFileFormat = format
  form.printFileSizeBytes = file.size
  form.printFileHash = ''
  form.printFileStorageKey = ''
  form.validationStatus = 'needs_validation'
  form.validationMessage = 'Arquivo selecionado. Salve para enviar e depois valide a receita.'
}
const clearUnknownRecipeValues = () => Object.assign(form, {
  layer: '', infill: '', nozzleMm: '', bedTemperature: '', nozzleTemperature: '',
  support: null, scalePercent: '', allowedMaterials: ''
})
const enableRecipe = () => {
  recipeEnabled.value = true
  if (hasPrintRecipe.value) return
  clearUnknownRecipeValues()
  form.validationStatus = 'needs_validation'
  form.validationMessage = 'Sem arquivo de impressão; parâmetros devem ser informados manualmente.'
}
const hydrateForm = (product: any) => {
  const time = splitTime(product.time)
  const hasFile = Boolean(product.printFileName || product.printFileStorageKey)
  const hasRecipeData = hasFile || hasStoredRecipeSettings(product)
  const profile = product.printProfile || {}
  const inventoryMatches = Boolean(product.printFileHash && profile.plateInventoryHash === product.printFileHash)
  const plateOptions = inventoryMatches && Array.isArray(profile.plateOptions) ? profile.plateOptions : []
  const savedPlateIndex = Number(profile.plateIndex)
  const plateIndex = inventoryMatches && Number.isSafeInteger(savedPlateIndex) && savedPlateIndex > 0
    ? savedPlateIndex
    : plateOptions.length === 1 ? Number(plateOptions[0].index) : ''
  const recipeNumber = (value: unknown, fallback: unknown, defaultValue: number) => {
    if (hasRecipeData) {
      const foundValue = [value, fallback].find((candidate) => candidate != null && Number(candidate) > 0)
      return foundValue == null ? '' : Number(foundValue)
    }
    return Number(value || fallback || defaultValue)
  }

  Object.assign(form, {
    name: product.name || '',
    sku: product.sku || '',
    category: product.category || 'Decoracao',
    description: product.description || product.subtitle || '',
    status: product.status || 'Ativo',
    thumb: product.thumb || 'vase',
    printerId: product.printerId || printers.value.find((printer) => printer.name === product.printer)?.id || '',
    filamentId: product.filamentId || filaments.value.find((filament) => filament.name === product.filament)?.id || '',
    weight: Number(product.weight || 0),
    wastePercent: Number(product.costBreakdown?.wastePercent || 0),
    failurePercent: Number(product.costBreakdown?.failurePercent || 0),
    hours: time.hours,
    minutes: time.minutes,
    unitsPerRun: Number(product.costBreakdown?.unitsPerRun ?? product.costBreakdown?.batchQuantity ?? product.costBreakdown?.quantity ?? 1),
    layer: recipeNumber(product.layer, product.printProfile?.layerHeightMm, 0.2),
    infill: recipeNumber(product.infill, product.printProfile?.infillPercent, 15),
    dimensions: product.dimensions || '',
    printFileName: product.printFileName || '',
    printFileFormat: product.printFileFormat || '',
    printFileHash: product.printFileHash || '',
    printFileSizeBytes: Number(product.printFileSizeBytes || 0),
    printFileStorageKey: product.printFileStorageKey || '',
    plateIndex,
    plateOptions,
    plateInventoryHash: inventoryMatches ? profile.plateInventoryHash : '',
    nozzleMm: recipeNumber(product.compatibility?.nozzleMm, undefined, 0.4),
    bedTemperature: recipeNumber(product.printProfile?.bedTemperature, undefined, 60),
    nozzleTemperature: recipeNumber(product.printProfile?.nozzleTemperature, undefined, 205),
    support: hasRecipeData && typeof product.printProfile?.support !== 'boolean'
      ? null
      : product.printProfile?.support === true,
    scalePercent: recipeNumber(product.printProfile?.scalePercent, undefined, 100),
    allowedMaterials: Array.isArray(product.compatibility?.materials)
      ? product.compatibility.materials.join(', ')
      : hasRecipeData ? '' : 'PLA',
    validationStatus: product.validationStatus || 'needs_validation',
    validationMessage: product.validationMessage || '',
    packaging: Number(product.packaging || 0),
    materials: Number(product.materials || 0),
    labor: Number(product.labor || 0),
    setupMinutes: Number(product.costBreakdown?.setupMinutes || 0),
    postProcessingMinutes: Number(product.costBreakdown?.postProcessingMinutes || 0),
    packagingMinutes: Number(product.costBreakdown?.packagingMinutes || 0),
    laborRatePerHour: Number(product.costBreakdown?.laborRatePerHour || 0),
    printerPurchasePrice: Number(product.costBreakdown?.printerPurchasePrice || 0),
    printerLifespanHours: Number(product.costBreakdown?.printerLifespanHours || 5000),
    machineMaintenancePerHour: Number(product.costBreakdown?.machineMaintenancePerHour || 0),
    minimumPrice: Number(product.costBreakdown?.minimumPrice || 0),
    energy: product.energy !== false,
    shopeeFee: Number(product.costBreakdown?.shopeeFeePercent || 0),
    otherMarketplaceFee: Number(product.costBreakdown?.otherMarketplaceFeePercent || 0),
    marketplaceFee: Number(product.marketplaceFee || product.costBreakdown?.additionalFeePercent || 0),
    taxPercent: Number(product.costBreakdown?.taxPercent || 0),
    otherCosts: Number(product.costBreakdown?.otherCosts || 0),
    price: Number(product.price || 0),
    desiredMargin: Number(product.desiredMargin || 40)
  })
  recipeOrigin.value = product.printProfile?.recipeOrigin || null
  manuallyEditedRecipeFields.value = new Set()
  recipeEnabled.value = Boolean(product.printFileName || product.printFileStorageKey || hasStoredRecipeSettings(product))
}
watch([products, editingId], ([list, id]) => {
  if (!id) {
    hydratedFor.value = ''
    return
  }
  if (hydratedFor.value === id) return
  const product = list.find((item) => item.id === id)
  if (product) {
    hydrateForm(product)
    hydratedFor.value = id
  }
}, { immediate: true })
watch(settings, (value) => {
  if (isEditing.value || hydratedFor.value) return
  const defaultMargin = Number((value?.preferences as Record<string, unknown> | undefined)?.defaultMargin)
  if (Number.isFinite(defaultMargin) && defaultMargin >= 0) form.desiredMargin = defaultMargin
}, { immediate: true })
onMounted(() => {
  if (editingId.value || String(route.query.from || '') !== 'calculator' || !import.meta.client) return
  const raw = sessionStorage.getItem('printflow-calculator-draft')
  if (!raw) return
  try {
    const draft = JSON.parse(raw)
    Object.assign(form, {
      printerId: draft.printerId || '', filamentId: draft.filamentId || '', weight: Number(draft.weight || 0), wastePercent: Number(draft.wastePercent || 0), failurePercent: Number(draft.failurePercent || 0),
      hours: Number(draft.hours || 0), minutes: Number(draft.minutes || 0), unitsPerRun: Number(draft.unitsPerRun ?? draft.batchQuantity ?? draft.quantity ?? 1), packaging: Number(draft.packaging || 0),
      materials: Number(draft.materials || 0), labor: Number(draft.labor || 0), setupMinutes: Number(draft.setupMinutes || 0), postProcessingMinutes: Number(draft.postProcessingMinutes || 0), packagingMinutes: Number(draft.packagingMinutes || 0), laborRatePerHour: Number(draft.laborRatePerHour || 0), printerPurchasePrice: Number(draft.printerPurchasePrice || 0), printerLifespanHours: Number(draft.printerLifespanHours || 5000), machineMaintenancePerHour: Number(draft.machineMaintenancePerHour || 0), minimumPrice: Number(draft.minimumPrice || 0), otherCosts: Number(draft.otherCosts || 0),
      energy: draft.energyEnabled !== false, marketplaceFee: Number(draft.marketplaceFee || 0), taxPercent: Number(draft.taxPercent || 0),
      price: Number(draft.suggestedPrice || 0), desiredMargin: Number(draft.desiredMargin || 40)
    })
    sessionStorage.removeItem('printflow-calculator-draft')
    notify('Simulação carregada. Complete apenas os dados necessários para salvar o produto.')
  } catch {
    sessionStorage.removeItem('printflow-calculator-draft')
  }
})
onBeforeUnmount(() => {
  if (imagePreviewUrl.value) URL.revokeObjectURL(imagePreviewUrl.value)
})
const validate = () => {
  Object.keys(errors).forEach(key => delete errors[key])
  if (!form.name.trim()) errors.name = 'Informe o nome do produto.'
  if (!form.sku.trim()) errors.sku = 'Informe o SKU.'
  if (Number(form.price) < 0) errors.price = 'O preço de venda não pode ser negativo.'
  if (form.weight < 0) errors.weight = 'Informe um peso válido.'
  if (form.dimensions.trim() && !parseDimensions(form.dimensions)) {
    errors.dimensions = 'Use dimensoes no formato 120 x 80 x 45 mm.'
  }
  if (form.printFileName.trim() && !form.printFileFormat.trim()) errors.printFileFormat = 'Informe o formato do arquivo.'
  if (form.printFileFormat.trim() && !form.printFileName.trim()) errors.printFileName = 'Informe o nome do arquivo.'
  if (form.printFileFormat && !allowedPrintFileFormats.has(form.printFileFormat.toLowerCase())) errors.printFileFormat = 'Use 3MF, G-code ou BGCODE.'
  const fileExtension = form.printFileName.split('.').pop()?.toLowerCase() || ''
  if (fileExtension && form.printFileFormat && fileExtension !== form.printFileFormat.toLowerCase()) errors.printFileFormat = 'Formato diferente da extensão do arquivo.'
  if (form.validationStatus === 'validated') {
    if (!Number(form.nozzleMm) || Number(form.nozzleMm) <= 0) errors.nozzleMm = 'Informe o diâmetro do bico usado na receita.'
    if (!Number(form.layer) || Number(form.layer) <= 0) errors.layer = 'Informe a altura de camada.'
    if (!Number(form.infill) || Number(form.infill) <= 0 || Number(form.infill) > 100) errors.infill = 'Informe preenchimento entre 1% e 100%.'
  }
  const printerNozzle = Number((selectedPrinter.value as any)?.nozzleMm || 0)
  if (printerNozzle > 0 && Number(form.nozzleMm) > 0 && Math.abs(Number(form.nozzleMm) - printerNozzle) > 0.01) errors.nozzleMm = `A impressora selecionada está cadastrada com bico de ${printerNozzle} mm.`
  const productDimensions = parseDimensions(form.dimensions)
  const printerVolume = parseDimensions(String(selectedPrinter.value?.volume || ''))
  if (productDimensions && printerVolume && (productDimensions.x > printerVolume.x || productDimensions.y > printerVolume.y || productDimensions.z > printerVolume.z)) errors.dimensions = `Produto maior que o volume da impressora (${selectedPrinter.value?.volume}).`
  if (form.validationStatus === 'validated' && (!hasPrintRecipe.value || !form.printFileHash.trim() || !form.dimensions.trim())) errors.validationStatus = 'Para marcar como validado, envie um arquivo e informe dimensões e hash.'
  return Object.keys(errors).length === 0
}
const save = async () => {
  if (!validate() || saving.value) return
  saving.value = true
  try {
    const hadSelectedPrintFile = Boolean(selectedPrintFile.value)
    const hadSelectedImage = Boolean(selectedImageFile.value)
    const allowedMaterials = form.allowedMaterials.split(',').map((item) => item.trim()).filter(Boolean)
    const saveRecipe = hasRecipeDataForSave()
    const recipeOriginPayload = buildRecipeOrigin(
      recipeOrigin.value,
      form,
      hasPrintRecipe.value,
      form.printFileHash,
      [...manuallyEditedRecipeFields.value]
    )
    const payload = {
      id: editingId.value || undefined,
      name: form.name.trim(),
      subtitle: form.description.trim().slice(0, 42),
      sku: form.sku.trim(),
      category: form.category,
      description: form.description.trim(),
      printerId: form.printerId,
      printer: selectedPrinter.value?.name || '',
      price: form.price,
      weight: form.weight,
      time: `${form.hours}h ${form.minutes}m`,
      ...buildRecipePayload(saveRecipe, allowedMaterials, recipeOriginPayload),
      filamentId: form.filamentId,
      filament: selectedFilament.value?.name || '',
      filamentColor: selectedFilament.value?.colorHex || '#555b64',
      packaging: form.packaging,
      materials: form.materials,
      labor: form.labor,
      energy: form.energy,
      marketplaceFee: form.marketplaceFee,
      desiredMargin: form.desiredMargin,
      costBreakdown: costBreakdown.value,
      cost: totalCost.value,
      profit: profit.value,
      margin: margin.value,
      status: form.status,
      thumb: form.thumb || 'vase'
    }
    const saved = isEditing.value ? payload : await createProduct(payload)
    if (isEditing.value) await updateItem('products', payload)
    const productId = String(saved.id || editingId.value || '')
    if (selectedImageFile.value && productId) {
      const imageUpload = await uploadProductImage(productId, selectedImageFile.value)
      if (imageUpload.product) hydrateForm(imageUpload.product)
      selectedImageFile.value = null
    }
    if (selectedPrintFile.value && productId) {
      const upload = await uploadProductPrintFile(productId, selectedPrintFile.value)
      if (upload.product) hydrateForm(upload.product)
      selectedPrintFile.value = null
    }
    if (selectedPrintFile.value) {
      // O upload nao foi concluido; mantenha o arquivo selecionado para nova tentativa.
      return
    }
    if (hadSelectedPrintFile && !form.dimensions.trim()) {
      notify('Arquivo enviado, mas nao foi possivel obter as dimensoes automaticamente. Informe-as para revisar a receita.', 'info')
      if (!isEditing.value && productId) await router.replace(`/produtos/novo?id=${productId}`)
      return
    }
    if (hadSelectedPrintFile) {
      notify('Arquivo processado. Revise os dados importados da receita antes de concluir.', 'info')
      if (!isEditing.value && productId) await router.replace(`/produtos/novo?id=${productId}`)
      return
    }
    if (hadSelectedImage && imagePreviewUrl.value) {
      URL.revokeObjectURL(imagePreviewUrl.value)
      imagePreviewUrl.value = ''
    }
    notify(isEditing.value ? 'Produto atualizado com sucesso' : 'Produto salvo com sucesso')
    router.push('/produtos')
  } catch (error) {
    if (await subscription.refreshAfterLimitError(error)) {
      notify('Limite do plano FREE atingido. Revise o aviso ou conheça o PRO.', 'info')
      return
    }
    notify(error instanceof Error ? error.message : 'Não foi possível salvar o produto.', 'info')
  } finally {
    saving.value = false
  }
}
onMounted(() => { void subscription.load() })
</script>
<template>
  <div class="product-editor">
    <PageHeader
      :title="isEditing ? 'Editar produto' : 'Novo produto'"
      :subtitle="isEditing ? 'Atualize os dados comerciais, a produção e a receita do produto.' : 'Comece pelo essencial. Produção, custos detalhados e arquivo de impressão são opcionais.'"
    >
      <NuxtLink class="btn" to="/produtos">Cancelar</NuxtLink>
    </PageHeader>
    <PlanLimitNotice v-if="!isEditing" resource="products" label="produtos" remaining-text="Seu catálogo, custos e vendas dos produtos atuais continuam disponíveis. A edição dos produtos existentes não é bloqueada." />

    <form class="product-editor__layout" @submit.prevent="save">
      <main class="product-editor__main">
        <nav class="product-editor__steps" aria-label="Etapas do cadastro">
          <span class="is-active"><b>01</b> Produto</span>
          <span :class="{ 'is-complete': form.printerId || form.filamentId || form.weight > 0 }"><b>02</b> Produção</span>
          <span :class="{ 'is-complete': hasPrintRecipe }"><b>03</b> Receita</span>
          <span :class="{ 'is-complete': form.price > 0 }"><b>04</b> Preço</span>
        </nav>

        <section class="product-editor__notice">
          <span class="product-editor__notice-icon"><UiIcon name="box" :size="20" /></span>
          <div>
            <strong>Cadastro rápido disponível</strong>
            <p>Somente nome e SKU são obrigatórios. Você pode completar custos e receita de impressão depois.</p>
          </div>
        </section>

        <section class="form-card product-form-section">
          <div class="product-form-section__head">
            <div>
              <span class="product-form-section__eyebrow">Etapa essencial</span>
              <h2>Identificação do produto</h2>
              <p>Dados usados nas vendas, no estoque e nos relatórios.</p>
            </div>
            <span class="badge badge--green">2 campos obrigatórios</span>
          </div>

          <div class="product-photo-field">
            <ProductThumb :type="form.thumb" :product-id="editingId" :preview-url="imagePreviewUrl" :size="96" />
            <div class="product-photo-field__copy">
              <strong>Foto de apresentação</strong>
              <p>Use uma foto real do produto para facilitar a identificação nas vendas, no estoque e nos relatórios.</p>
              <label class="btn btn--ghost product-photo-field__button">
                <UiIcon name="upload" :size="16" />
                {{ selectedImageFile ? 'Trocar foto selecionada' : form.thumb.startsWith('photo:') ? 'Trocar foto' : 'Adicionar foto' }}
                <input type="file" accept="image/jpeg,image/png,image/webp" hidden @change="handleImageSelect">
              </label>
              <small>JPG, PNG ou WEBP · máximo de 5 MB</small>
            </div>
          </div>

          <div class="form-grid">
            <div class="field col-6" :class="{ 'field--error': errors.name }">
              <label>Nome do produto *</label>
              <input v-model="form.name" required placeholder="Ex.: Vaso espiral grande">
              <small v-if="errors.name" class="field__error">{{ errors.name }}</small>
            </div>
            <div class="field col-3" :class="{ 'field--error': errors.sku }">
              <label>SKU *</label>
              <input v-model="form.sku" required placeholder="Ex.: VAS-001">
              <small v-if="errors.sku" class="field__error">{{ errors.sku }}</small>
            </div>
            <div class="field col-3">
              <label>Status</label>
              <select v-model="form.status"><option>Ativo</option><option>Rascunho</option></select>
            </div>
            <div class="field col-4">
              <label>Categoria <span class="field__optional">opcional</span></label>
              <select v-model="form.category"><option>Decoração</option><option>Acessórios</option><option>Brinquedos</option><option>Organizadores</option><option>Outros</option></select>
            </div>
            <div class="field col-8">
              <label>Descrição <span class="field__optional">opcional</span></label>
              <textarea v-model="form.description" placeholder="Uma descrição curta para identificar o produto" />
            </div>
          </div>
        </section>

        <details class="product-optional-card" open>
          <summary>
            <span class="product-optional-card__icon"><UiIcon name="settings" :size="19" /></span>
            <span><strong>Produção e custos</strong><small>Opcional — melhora o cálculo de custo e lucro</small></span>
            <span class="product-optional-card__state">Expandir</span>
          </summary>
          <div class="product-optional-card__body">
            <div class="form-grid">
              <div class="field col-4">
                <label>Impressora <span class="field__optional">opcional</span></label>
                <select v-model="form.printerId"><option value="">Sem impressora vinculada</option><option v-for="printer in printers" :key="printer.id" :value="printer.id">{{ printer.name }}</option></select>
              </div>
              <div class="field col-4">
                <label>Filamento <span class="field__optional">opcional</span></label>
                <select v-model="form.filamentId"><option value="">Sem filamento vinculado</option><option v-for="filament in filaments" :key="filament.id" :value="filament.id">{{ filament.name }} — {{ filament.material }}</option></select>
              </div>
              <div class="field col-2">
                <label>Peso por peça (g)</label>
                <input v-model.number="form.weight" type="number" min="0" step="0.1">
              </div>
              <div class="field col-2">
                <label>Unidades vendáveis por impressão <span class="field__optional">opcional</span></label>
                <input v-model.number="form.unitsPerRun" type="number" min="1" step="1">
                <small>Informe produtos completos por arquivo. Partes como corpo e tampa do mesmo produto contam como uma unidade.</small>
              </div>
              <div class="field col-2"><label>Horas do lote</label><input v-model.number="form.hours" type="number" min="0"></div>
              <div class="field col-2"><label>Minutos do lote</label><input v-model.number="form.minutes" type="number" min="0" max="59"></div>
              <div class="field col-2"><label>Perda de material (%)</label><input v-model.number="form.wastePercent" type="number" min="0" step="0.1"></div>
              <div class="field col-2"><label>Risco de falha (%)</label><input v-model.number="form.failurePercent" type="number" min="0" max="95" step="0.1"></div>
              <div class="field col-2"><label>Embalagem (R$)</label><input v-model.number="form.packaging" type="number" min="0" step="0.01"></div>
              <div class="field col-2"><label>Materiais extras (R$)</label><input v-model.number="form.materials" type="number" min="0" step="0.01"></div>
              <div class="field col-3"><label>Mão de obra fixa (R$) <span class="field__optional">opcional</span></label><input v-model.number="form.labor" type="number" min="0" step="0.01"></div>
              <div class="field col-3"><label>Outros gastos (R$)</label><input v-model.number="form.otherCosts" type="number" min="0" step="0.01"></div>
              <div class="field col-3"><label>Taxas de venda (%)</label><input v-model.number="form.marketplaceFee" type="number" min="0" step="0.1"></div>
              <div class="field col-3"><label>Impostos (%)</label><input v-model.number="form.taxPercent" type="number" min="0" step="0.1"></div>
              <div class="field col-3"><label>Taxa Shopee (%)</label><input v-model.number="form.shopeeFee" type="number" min="0" step="0.1"></div>
              <div class="field col-3"><label>Outros marketplaces (%)</label><input v-model.number="form.otherMarketplaceFee" type="number" min="0" step="0.1"></div>
              <div class="field col-6">
                <label>Energia da impressão</label>
                <div class="switch-row"><span>{{ form.energy ? 'Incluída no custo' : 'Não incluída' }}</span><button type="button" class="switch" :class="{ active: form.energy }" @click="form.energy = !form.energy" /></div>
              </div>
            </div>

            <details class="product-subdetails">
              <summary>Custos avançados de mão de obra e máquina</summary>
              <div class="form-grid">
                <div class="field col-3"><label>Preparação (min)</label><input v-model.number="form.setupMinutes" type="number" min="0"></div>
                <div class="field col-3"><label>Pós-processamento (min)</label><input v-model.number="form.postProcessingMinutes" type="number" min="0"></div>
                <div class="field col-3"><label>Embalagem (min)</label><input v-model.number="form.packagingMinutes" type="number" min="0"></div>
                <div class="field col-3"><label>Valor da hora (R$)</label><input v-model.number="form.laborRatePerHour" type="number" min="0" step="0.01"></div>
                <div class="field col-3"><label>Valor da impressora (R$)</label><input v-model.number="form.printerPurchasePrice" type="number" min="0" step="0.01"></div>
                <div class="field col-3"><label>Vida útil (h)</label><input v-model.number="form.printerLifespanHours" type="number" min="1"></div>
                <div class="field col-3"><label>Manutenção por hora (R$)</label><input v-model.number="form.machineMaintenancePerHour" type="number" min="0" step="0.01"></div>
                <div class="field col-3"><label>Preço mínimo (R$)</label><input v-model.number="form.minimumPrice" type="number" min="0" step="0.01"></div>
              </div>
            </details>
          </div>
        </details>

        <section class="form-card product-form-section product-recipe">
          <div class="product-form-section__head">
            <div>
              <span class="product-form-section__eyebrow">Opcional</span>
              <h2>Receita de impressão</h2>
              <p>Use apenas se quiser vincular um arquivo e parâmetros técnicos ao produto.</p>
            </div>
            <span class="badge" :class="hasPrintRecipe ? 'badge--green' : 'badge--gray'">{{ hasPrintRecipe ? 'Arquivo vinculado' : 'Sem arquivo' }}</span>
          </div>

          <div v-if="!recipeEnabled" class="product-recipe__empty">
            <span><UiIcon name="upload" :size="24" /></span>
            <div><strong>Você pode salvar sem arquivo</strong><p>Adicione 3MF, G-code ou BGCODE agora ou em outro momento.</p></div>
            <button type="button" class="btn" @click="enableRecipe">Adicionar receita</button>
          </div>

          <div v-else class="product-recipe__content">
            <p v-if="!hasPrintRecipe && !hasRecipeDataForSave()" class="product-recipe__notice">Nenhum parâmetro foi informado. Cada campo fica marcado como “Não informado” até você preencher manualmente ou anexar um arquivo.</p>
            <p v-else-if="!hasPrintRecipe" class="product-recipe__notice">Sem arquivo de impressão: os valores preenchidos são manuais e permanecem pendentes. O slicing automático só fica disponível depois de anexar e validar um arquivo.</p>
            <label class="upload-zone">
              <input type="file" accept=".3mf,.gcode,.bgcode" hidden @change="handlePrintFileSelect">
              <span><UiIcon name="upload" :size="28" /><strong>{{ selectedPrintFile?.name || form.printFileName || 'Selecionar arquivo de impressão' }}</strong><small>3MF, G-code ou BGCODE. O arquivo será enviado depois que o produto for criado.</small></span>
            </label>

            <div v-if="hasPrintRecipe" class="product-recipe__imported">
              <UiIcon name="check" :size="20" />
              <div>
                <strong>{{ form.printFileHash ? 'Origem e revisão do arquivo' : 'Arquivo selecionado; aguardando envio e extração' }}</strong>
                <p>{{ form.validationMessage || 'A origem de cada parâmetro é indicada junto ao respectivo campo.' }}</p>
              </div>
            </div>

            <div v-if="hasPrintRecipe && form.printFileFormat === '3mf'" class="field">
              <label for="print-plate-index">Placa do projeto 3MF <span class="field__optional">{{ form.plateOptions.length > 1 ? 'obrigatória' : 'opcional' }}</span></label>
              <select v-if="form.plateOptions.length" id="print-plate-index" v-model.number="form.plateIndex">
                <option v-if="form.plateOptions.length > 1" :value="''">Selecione uma placa</option>
                <option v-for="plate in form.plateOptions" :key="plate.index" :value="plate.index">{{ plate.index }} · {{ plate.name || `Placa ${plate.index}` }}</option>
              </select>
              <input v-else id="print-plate-index" v-model.number="form.plateIndex" type="number" min="1" step="1" placeholder="Índice da placa, se conhecido">
              <small v-if="form.plateOptions.length > 1">O projeto tem várias placas. Escolha qual placa deve ser fatiada; sem escolha, o fatiamento fica bloqueado.</small>
              <small v-else-if="form.plateOptions.length === 1">Uma placa foi identificada e será selecionada automaticamente.</small>
              <small v-else>Não foi possível extrair a lista de placas. Informe o índice apenas se souber qual placa usar; se o Agent encontrar várias saídas sem uma escolha válida, ele bloqueará o início.</small>
            </div>

            <div class="form-grid product-recipe__fields">
              <div class="field col-4" :class="{ 'field--error': errors.dimensions }"><label>Dimensões (mm) <span class="field__optional">opcional</span><small class="product-recipe__origin">{{ recipeFieldLabel('dimensions', form.dimensions) }}</small></label><input v-model="form.dimensions" placeholder="120 x 80 x 45" @input="markRecipeFieldManual('dimensions')"><small v-if="errors.dimensions" class="field__error">{{ errors.dimensions }}</small></div>
              <div class="field col-2" :class="{ 'field--error': errors.layer }"><label>Camada (mm)<small class="product-recipe__origin">{{ recipeFieldLabel('layerHeightMm', form.layer) }}</small></label><input v-model.number="form.layer" type="number" step=".01" min="0" @input="markRecipeFieldManual('layerHeightMm')"><small v-if="errors.layer" class="field__error">{{ errors.layer }}</small></div>
              <div class="field col-2" :class="{ 'field--error': errors.infill }"><label>Preenchimento (%)<small class="product-recipe__origin">{{ recipeFieldLabel('infillPercent', form.infill) }}</small></label><input v-model.number="form.infill" type="number" min="0" max="100" @input="markRecipeFieldManual('infillPercent')"><small v-if="errors.infill" class="field__error">{{ errors.infill }}</small></div>
              <div class="field col-2" :class="{ 'field--error': errors.nozzleMm }"><label>Bico (mm)<small class="product-recipe__origin">{{ recipeFieldLabel('nozzleMm', form.nozzleMm) }}</small></label><input v-model.number="form.nozzleMm" type="number" step=".1" min="0" @input="markRecipeFieldManual('nozzleMm')"><small v-if="errors.nozzleMm" class="field__error">{{ errors.nozzleMm }}</small></div>
              <div class="field col-2"><label>Escala (%)<small class="product-recipe__origin">{{ recipeFieldLabel('scalePercent', form.scalePercent) }}</small></label><input v-model.number="form.scalePercent" type="number" min="1" @input="markRecipeFieldManual('scalePercent')"></div>
              <div class="field col-3"><label>Temperatura do bico (°C)<small class="product-recipe__origin">{{ recipeFieldLabel('nozzleTemperature', form.nozzleTemperature) }}</small></label><input v-model.number="form.nozzleTemperature" type="number" min="0" @input="markRecipeFieldManual('nozzleTemperature')"></div>
              <div class="field col-3"><label>Temperatura da mesa (°C)<small class="product-recipe__origin">{{ recipeFieldLabel('bedTemperature', form.bedTemperature) }}</small></label><input v-model.number="form.bedTemperature" type="number" min="0" @input="markRecipeFieldManual('bedTemperature')"></div>
              <div class="field col-3"><label>Materiais compatíveis<small class="product-recipe__origin">{{ recipeFieldLabel('materials', form.allowedMaterials) }}</small></label><input v-model="form.allowedMaterials" placeholder="PLA, PETG" @input="markRecipeFieldManual('materials')"></div>
              <div class="field col-3" :class="{ 'field--error': errors.validationStatus }"><label>Status da receita</label><select v-model="form.validationStatus"><option value="needs_validation">Pendente</option><option value="validated">Validada</option><option value="blocked">Bloqueada</option></select><small v-if="errors.validationStatus" class="field__error">{{ errors.validationStatus }}</small></div>
              <div class="field col-4"><label>Usar suporte<small class="product-recipe__origin">{{ recipeFieldLabel('support', form.support) }}</small></label><select :value="form.support == null ? '' : String(form.support)" @change="form.support = ($event.target as HTMLSelectElement).value === '' ? null : ($event.target as HTMLSelectElement).value === 'true'; markRecipeFieldManual('support')"><option value="">Não identificado — escolha</option><option value="true">Ativado</option><option value="false">Desativado</option></select></div>
              <div class="field col-8"><label>Observação da validação</label><input v-model="form.validationMessage" placeholder="Ex.: Perfil conferido no slicer"></div>
            </div>
          </div>
        </section>

        <section class="form-card product-form-section product-price-section">
          <div class="product-form-section__head">
            <div><span class="product-form-section__eyebrow">Finalização</span><h2>Preço de venda</h2><p>Você pode deixar o preço em zero e completar depois.</p></div>
          </div>
          <div class="form-grid">
            <div class="field col-4" :class="{ 'field--error': errors.price }"><label>Preço de venda (R$) <span class="field__optional">opcional</span></label><input v-model.number="form.price" type="number" min="0" step="0.01"><small v-if="errors.price" class="field__error">{{ errors.price }}</small></div>
            <div class="field col-8"><label>Margem desejada: <strong>{{ form.desiredMargin }}%</strong></label><input v-model.number="form.desiredMargin" class="product-margin-range" type="range" min="0" max="80" step="1"><small>O cálculo ao lado é atualizado automaticamente.</small></div>
            <div v-if="pricing.suggestedPrice > 0" class="product-price-suggestion col-12"><span>Preço sugerido pelos custos e margem: <strong>{{ formatCurrency(pricing.suggestedPrice) }}</strong></span><button type="button" class="btn btn--ghost" @click="form.price = pricing.suggestedPrice">Usar preço sugerido</button></div>
          </div>
        </section>
      </main>

      <aside class="product-editor__aside">
        <div class="detail-card product-summary">
          <div class="product-summary__identity">
            <ProductThumb :type="form.thumb" :product-id="editingId" :preview-url="imagePreviewUrl" :size="72" />
            <div><small>Prévia do produto</small><h3>{{ form.name || 'Produto sem nome' }}</h3><p>{{ form.sku || 'SKU ainda não informado' }} · {{ form.status }}</p></div>
          </div>

          <div class="product-summary__metrics">
            <div><small>Custo estimado</small><strong>{{ formatCurrency(totalCost) }}</strong></div>
            <div><small>Preço de venda</small><strong>{{ form.price > 0 ? formatCurrency(form.price) : 'Pendente' }}</strong></div>
            <div><small>Lucro líquido</small><strong :class="profit >= 0 ? 'money-positive' : 'money-negative'">{{ formatCurrency(profit) }}</strong></div>
            <div><small>Margem líquida</small><strong :class="margin >= 0 ? 'money-positive' : 'money-negative'">{{ margin.toFixed(1) }}%</strong></div>
          </div>

          <div v-if="unitsPerRun > 1" class="product-summary__batch">
            <UiIcon name="printer" :size="17" />
            <div><strong>{{ unitsPerRun }} unidade(s) vendável(is) por execução</strong><small>Uma execução do arquivo produz este conjunto completo · {{ batchProductionMinutes }} min na mesa · {{ unitProductionMinutes.toFixed(1) }} min rateados por unidade</small></div>
          </div>

          <details class="product-summary__breakdown">
            <summary>Ver composição do custo</summary>
            <div class="detail-list">
              <div class="detail-list__row"><span>Material/filamento</span><strong>{{ formatCurrency(filamentCost) }}</strong></div>
              <div class="detail-list__row"><span>Energia</span><strong>{{ formatCurrency(energyCost) }}</strong></div>
              <div class="detail-list__row"><span>Embalagem e extras</span><strong>{{ formatCurrency(Number(form.packaging || 0) + Number(form.materials || 0)) }}</strong></div>
              <div class="detail-list__row"><span>Mão de obra</span><strong>{{ formatCurrency(pricing.laborCost) }}</strong></div>
              <div class="detail-list__row"><span>Taxas e impostos</span><strong>{{ formatCurrency(pricing.feeCost) }}</strong></div>
              <div v-if="unitsPerRun > 1" class="detail-list__row"><span>Custo da execução</span><strong>{{ formatCurrency(totalCost * unitsPerRun) }}</strong></div>
            </div>
          </details>

          <div class="product-summary__status" :class="{ 'product-summary__status--warning': form.price <= 0 || profit < 0 }">
            <UiIcon :name="form.price > 0 && profit >= 0 ? 'check' : 'info'" :size="18" />
            <div v-if="form.price <= 0"><strong>Preço ainda pendente</strong><p>O produto pode ser salvo como rascunho e precificado depois.</p></div>
            <div v-else-if="profit < 0"><strong>Preço abaixo do custo</strong><p>Revise o preço ou os custos antes de vender.</p></div>
            <div v-else><strong>Preço saudável</strong><p>O preço cobre os custos informados.</p></div>
          </div>

          <button class="btn btn--primary btn--wide product-summary__save" type="submit" :disabled="saving"><UiIcon name="save" :size="16" />{{ saving ? 'Salvando...' : isEditing ? 'Atualizar produto' : 'Salvar produto' }}</button>
          <NuxtLink class="btn btn--ghost btn--wide" to="/produtos">Cancelar</NuxtLink>
        </div>
      </aside>
    </form>
  </div>
</template>

<style scoped>
.product-editor__steps {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  overflow: hidden;
  border: 1px solid #dfe6ef;
  border-radius: 12px;
  background: #fff;
}
.product-editor__steps span {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 11px 14px;
  border-right: 1px solid #edf0f5;
  color: #7a8698;
  font-size: 11px;
  font-weight: 650;
}
.product-editor__steps span:last-child { border-right: 0; }
.product-editor__steps b {
  display: grid;
  width: 24px;
  height: 24px;
  place-items: center;
  border-radius: 7px;
  background: #f0f3f7;
  color: #6f7c90;
  font-size: 9px;
}
.product-editor__steps .is-active { color: #1759ba; background: #f7faff; }
.product-editor__steps .is-active b { color: #fff; background: #2563c7; }
.product-editor__steps .is-complete b { color: #087c4b; background: #e9f8f1; }
.product-photo-field {
  display: flex;
  align-items: center;
  gap: 18px;
  margin-bottom: 20px;
  border: 1px solid #e2e8f0;
  border-radius: 12px;
  padding: 16px;
  background: linear-gradient(135deg, #f8fbff, #fff);
}
.product-photo-field :deep(.product-thumb) {
  flex: 0 0 96px;
  border: 1px solid #d9e1eb;
  border-radius: 12px;
  background: #eef2f7;
}
.product-photo-field__copy { display: grid; gap: 5px; min-width: 0; }
.product-photo-field__copy strong { color: var(--ink); font-size: 13px; }
.product-photo-field__copy p { max-width: 580px; margin: 0; color: var(--muted); font-size: 10px; line-height: 1.5; }
.product-photo-field__copy small { color: #8793a6; font-size: 9px; }
.product-photo-field__button { width: max-content; margin-top: 3px; cursor: pointer; }
.product-recipe__imported {
  display: flex;
  align-items: flex-start;
  gap: 11px;
  border: 1px solid #bfe8d4;
  border-radius: 10px;
  padding: 13px 15px;
  background: #f1fbf6;
  color: #087c4b;
}
.product-recipe__imported > div { display: flex; flex-wrap: wrap; gap: 6px; }
.product-recipe__imported strong, .product-recipe__imported p { flex-basis: 100%; }
.product-recipe__imported strong { color: #11603e; font-size: 12px; }
.product-recipe__imported p { margin: 2px 0 5px; color: #527062; font-size: 10px; }
.product-recipe__origin { display: block; margin-top: 3px; color: var(--muted); font-size: 10px; font-weight: 500; line-height: 1.35; }
.product-recipe__notice { margin: 0; border: 1px solid #ead5a6; border-radius: 10px; padding: 10px 12px; background: #fff9e8; color: #76591b; font-size: 11px; line-height: 1.5; }
.product-summary__identity :deep(.product-thumb) { flex: 0 0 72px; border-radius: 11px; background: #eef2f7; }

@media (max-width: 760px) {
  .product-editor__steps { grid-template-columns: 1fr 1fr; }
  .product-editor__steps span:nth-child(2) { border-right: 0; }
  .product-editor__steps span:nth-child(-n + 2) { border-bottom: 1px solid #edf0f5; }
  .product-photo-field { align-items: flex-start; }
}
</style>
