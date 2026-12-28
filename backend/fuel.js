'use strict';
// Fuel and cost estimate. Optional: routes work without it.
// Values are estimates from typical mileage and live traffic, not measurements.
const { EDGES, speedKmh, LEVEL } = require('./graph');

// Important real-world km per litre (city conditions). Users can enter their own mileage instead.
const VEHICLES = {
  'Hero Splendor Plus': 65, 'Honda Shine 125': 55, 'Honda Activa 6G': 47, 'TVS Jupiter': 48,
  'Bajaj Pulsar 150': 45, 'TVS Apache RTR 160': 45, 'Yamaha R15': 42, 'Royal Enfield Classic 350': 35,
  'Suzuki Access 125': 46, 'Maruti Alto K10': 19, 'Maruti Swift': 18, 'Maruti Baleno': 18,
  'Hyundai i20': 15, 'Hyundai Creta': 13, 'Tata Nexon': 14, 'Honda City': 14,
  'Mahindra XUV700': 10, 'Toyota Innova Crysta': 11,
};

// Fuel use per km relative to the rated figure at 45 km/h (about 1.0 there).
const curve = v => 0.68 + 9 / v + 0.00006 * v * v;

/**
 * Estimate fuel for a route.
 * route: { edges: [edgeId], km }  traffic: array of congestion (0..1)
 * opts: { vehicle, mileage, passengers, ac, fuelPrice, calibration }
 * Returns null when no vehicle or mileage is given.
 */
function estimate(route, traffic, opts) {
  let mileage = 0;
  let label = '';
  if (opts.mileage > 0) { mileage = opts.mileage; label = 'Custom mileage'; }
  else if (opts.vehicle && Object.hasOwn(VEHICLES, opts.vehicle)) { mileage = VEHICLES[opts.vehicle]; label = opts.vehicle; }
  if (!(mileage > 0)) return null;

  const bike = mileage > 30;
  const people = opts.passengers || 1;
  const ac = !!opts.ac && !bike;
  const price = opts.fuelPrice || 107;
  const cal = opts.calibration || 1;
  const load = 1 + (people - 1) * (bike ? 0.06 : 0.02);

  let litres = 0;
  for (const id of route.edges) {
    const e = EDGES[id];
    const c = Math.max(0, Math.min(1, traffic[id] || 0));
    const v = speedKmh(e, c, false);
    litres += (e.km / mileage) * curve(v) * (1 + 0.30 * c * c) * load;
    if (ac) litres += 0.6 * (e.km / v); // AC draws extra fuel per hour of running
  }
  litres *= cal;
  const spread = opts.calibration ? 0.07 : 0.15;
  const lo = litres * (1 - spread), hi = litres * (1 + spread);
  return {
    vehicle: opts.mileage > 0 ? null : opts.vehicle,
    label,
    mileage: +mileage.toFixed(1),
    passengers: people,
    ac: !!opts.ac,
    acApplied: ac,
    fuelPrice: price,
    litres: +litres.toFixed(2),
    rangeLitres: [+lo.toFixed(2), +hi.toFixed(2)],
    cost: Math.round(litres * price),
    rangeCost: [Math.round(lo * price), Math.round(hi * price)],
    calibrated: !!opts.calibration,
    estimate: true,
  };
}

module.exports = { VEHICLES, estimate, LEVEL };
