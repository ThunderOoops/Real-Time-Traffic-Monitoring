// Approximate real-world km per litre. Users can enter their own mileage instead
const VEHICLES = {
  'Hero Splendor Plus': 65, 'Honda Shine 125': 55, 'Honda Activa 6G': 47, 'TVS Jupiter': 48,
  'Bajaj Pulsar 150': 45, 'TVS Apache RTR 160': 45, 'Yamaha R15': 42, 'Royal Enfield Classic 350': 35,
  'Suzuki Access 125': 46, 'Maruti Alto K10': 19, 'Maruti Swift': 18, 'Maruti Baleno': 18,
  'Hyundai i20': 15, 'Hyundai Creta': 13, 'Tata Nexon': 14, 'Honda City': 14,
  'Mahindra XUV700': 10, 'Toyota Innova Crysta': 11
};
// Congestion lowers efficiency by up to 35%
const litres = (edges, traffic, all, mileage) =>
  edges.reduce((sum, id) => sum + all[id].km / (mileage * (1 - 0.35 * traffic[id])), 0);
module.exports = { VEHICLES, litres };
