import { Text } from "@/shared/components/common/Text";
import { formatINR } from "@/core/utils/format";
import { GST_INCLUDED_LABEL, GST_RATE_LABEL } from "@/shared/pricing/gstDisclosure";
import type { CartTotals, AppliedPromo } from "@/features/cart/models";

interface Props {
  /**
   * Legacy/server documents can carry a partial totals object (or none at
   * all), so every field is read as possibly absent.
   */
  totals?: Partial<CartTotals> | null;
  promo?: AppliedPromo | null;
}

/** A money row is only renderable when the wire value is a real finite number. */
function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** OrderPriceSummary — read-only rendition of the placed-order totals. */
export function OrderPriceSummary({ totals: rawTotals, promo }: Props) {
  const totals = rawTotals ?? {};
  const subtotal = finite(totals.subtotal);
  const itemDiscount = finite(totals.itemDiscount);
  const promoDiscount = finite(totals.promoDiscount);
  const packingFee = finite(totals.packingFee);
  const deliveryFee = finite(totals.deliveryFee);
  const taxes = finite(totals.taxes);
  const grandTotal = finite(totals.grandTotal);
  return (
    <dl className="space-y-1.5">
      {subtotal !== null && <Row label="Subtotal" value={subtotal} />}
      {itemDiscount !== null && itemDiscount > 0 && (
        <Row label="Item discount" value={-itemDiscount} tone="success" />
      )}
      {promoDiscount !== null && promoDiscount > 0 && (
        <Row
          label={promo ? `Promo · ${promo.code}` : "Promo"}
          value={-promoDiscount}
          tone="success"
        />
      )}
      {packingFee !== null && packingFee > 0 && <Row label="Packing" value={packingFee} />}
      {deliveryFee !== null && deliveryFee > 0 && <Row label="Delivery" value={deliveryFee} />}
      {taxes !== null && (
        <Row
          label={
            totals.taxModel === "exclusive" || totals.foodGst !== undefined
              ? GST_RATE_LABEL
              : GST_INCLUDED_LABEL
          }
          value={taxes}
        />
      )}
      <div className="mt-2 flex items-center justify-between border-t border-divider pt-2">
        <Text variant="titleLarge">Grand total</Text>
        <Text variant="titleLarge" className="tabular-nums">
          {grandTotal === null ? "Unavailable" : formatINR(grandTotal)}
        </Text>
      </div>
    </dl>
  );
}

function Row({ label, value, tone }: { label: string; value: number; tone?: "success" }) {
  return (
    <div className="flex items-center justify-between">
      <dt className="type-body-medium text-text-secondary">{label}</dt>
      <dd
        className={
          "type-body-medium tabular-nums " +
          (tone === "success" ? "text-success" : "text-text-primary")
        }
      >
        {value < 0 ? `- ${formatINR(-value)}` : formatINR(value)}
      </dd>
    </div>
  );
}
