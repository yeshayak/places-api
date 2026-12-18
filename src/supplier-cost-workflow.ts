import { isFeatureEnabled } from './feature-flags';
import { getUserSession } from './utils/user-session';

const LOG_PREFIX = '[P21 EXT] [CostSync]';
let isWorkflowInitialized = false;

/**
 * Workflow to sync unit price changes to supplier cost in Purchase Order Entry.
 */
export const initSupplierCostWorkflow = () => {
  if (isWorkflowInitialized) return;
  isWorkflowInitialized = true;

  const observer = new MutationObserver(() => {
    const elements = document.querySelectorAll<HTMLElement>("[data-key*='tp_17_dw_17.unit_price_display']");
    elements.forEach((element) => {
      if (!element.dataset.listenerAttached) {
        element.addEventListener('change', (event) => handleUpdate(event.target));
        element.dataset.listenerAttached = 'true';
      }
    });
  });

  observer.observe(document.body, { childList: true, subtree: true });
  console.log(`${LOG_PREFIX} Monitoring unit price changes.`);
};

const odata = async (baseUrl: string, token: string, view: string, query: string) => {
  const r = await fetch(`${baseUrl}/odataservice/odata/view/${view}?${query}`, {
    headers: { accept: 'application/json', Authorization: `Bearer ${token}` },
  });
  if (!r.ok) throw new Error(`${view}: HTTP ${r.status}`);
  return (await r.json()).value as any[];
};

// Supplier cost is stored per the item's purchase pricing unit; the PO price is per the line's pricing unit.
const toPurchasePricingUnit = async (baseUrl: string, token: string, itemId: string, linePricingUnit: string, price: number) => {
  const id = itemId.replace(/'/g, "''");
  const [item] = await odata(baseUrl, token, 'p21_view_inv_mast', `$select=inv_mast_uid,purchase_pricing_unit_size&$filter=item_id eq '${id}'`);
  if (!item) throw new Error(`Item ${itemId} not found`);
  const uoms = await odata(baseUrl, token, 'p21_view_item_uom', `$select=unit_of_measure,unit_size&$filter=inv_mast_uid eq ${item.inv_mast_uid}`);
  const line = uoms.find((u) => String(u.unit_of_measure).toUpperCase() === linePricingUnit.toUpperCase());
  if (!line || !Number(line.unit_size)) throw new Error(`No unit size for ${linePricingUnit} on ${itemId}`);
  const purchaseSize = Number(item.purchase_pricing_unit_size) || 1;
  return Math.round((price / Number(line.unit_size)) * purchaseSize * 1e6) / 1e6;
};

const handleUpdate = async (target: EventTarget | null) => {
  if (!(target instanceof HTMLElement)) return;
  if (!isFeatureEnabled('cost')) return;

  const userSession = getUserSession();
  if (!userSession) return;

  const ng = (window as any).angular;
  const root = ng.element('#contextWindow').scope();
  const targetScope = ng.element(target).scope();
  const price = Number((target as HTMLInputElement).value);
  const itemId = targetScope.dataItem.item_id;
  const linePricingUnit = targetScope.dataItem.pricing_unit;
  if (!itemId || !linePricingUnit || !Number.isFinite(price)) return;

  let cost: number;
  try {
    cost = await toPurchasePricingUnit(userSession.p21SoaUrl, userSession.token, itemId, linePricingUnit, price);
  } catch (err) {
    console.error(`${LOG_PREFIX} Unit conversion failed:`, err);
    alert(`Supplier cost not updated: couldn't convert ${price} per ${linePricingUnit} to the item's purchase pricing unit.`);
    return;
  }

  const note = cost === price ? '' : ` (${price} per ${linePricingUnit}, converted to the purchase pricing unit)`;
  if (confirm(`Update supplier cost to ${cost}${note}?`)) {
    const supplierId = root.windowData['TABPAGE_1.tp_1_dw_1'][0].vendor_supplier_id;

    const body = {
      Name: 'Item',
      Description: null,
      UseCodeValues: false,
      IgnoreDisabled: true,
      Transactions: [
        {
          Status: 'New',
          DataElements: [
            {
              Name: 'TABPAGE_1.tp_1_dw_1',
              BusinessObjectName: null,
              Type: 'Form',
              Keys: ['item_id'],
              Rows: [
                {
                  Edits: [{ Name: 'item_id', Value: itemId, IgnoreIfEmpty: true }],
                  RelativeDateEdits: [],
                },
              ],
            },
            {
              Name: 'TABPAGE_6.tp_6_dw_6',
              BusinessObjectName: null,
              Type: 'List',
              Keys: ['supplier_id'],
              Rows: [
                {
                  Edits: [{ Name: 'supplier_id', Value: supplierId, IgnoreIfEmpty: true }],
                  RelativeDateEdits: [],
                },
              ],
            },
            {
              Name: 'TABPAGE_7.tp_7_dw_7',
              BusinessObjectName: null,
              Type: 'Form',
              Keys: ['supplier_id'],
              Rows: [
                {
                  Edits: [
                    { Name: 'supplier_id', Value: supplierId, IgnoreIfEmpty: true },
                    { Name: 'cost', Value: String(cost), IgnoreIfEmpty: true },
                  ],
                  RelativeDateEdits: [],
                },
              ],
            },
          ],
          Documents: null,
        },
      ],
      Query: null,
      FieldMap: [],
      TransactionSplitMethod: 0,
      Parameters: null,
    };

    fetch(`${userSession.p21SoaUrl}/uiserver0/api/v2/transaction`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userSession.token}`,
      },
      body: JSON.stringify(body),
    })
      .then((r) => r.text())
      .then((res) => console.info(`${LOG_PREFIX} Result:`, res))
      .catch((err) => console.error(`${LOG_PREFIX} Error:`, err));
  }
};
