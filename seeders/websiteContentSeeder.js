import 'dotenv/config';
import mongoose from 'mongoose';
import CompanySetting from '../models/CompanySetting.js';
import Brand from '../models/Brand.js';
import Service from '../models/Service.js';
import ServiceCategory from '../models/ServiceCategory.js';

export const WEBSITE_BRANDS = [
  ['grundfos', 'GRUNDFOS', 'Water Pumps', '/assets/brands/grundfos.svg'],
  ['koel', 'KOEL', 'Electric Motors', '/assets/brands/koel.svg'],
  ['ventura', 'Ventura', 'Pumps', '/assets/brands/ventura.svg'],
  ['spark-3x', 'SPARK-3X', 'Heat Pumps', '/assets/brands/spark3x.svg'],
  ['racold', 'Racold', 'Solar & Heat Pumps', '/assets/brands/racold.svg'],
  ['v-guard', 'V-GUARD', 'Solar & Heat Pumps', '/assets/brands/vguard.svg'],
  ['wisy', 'WISY', 'Rainwater Filters', '/assets/brands/wisy.svg'],
  ['sinicon', 'SINICON', 'Pump Controllers', '/assets/brands/sinicon.svg'],
  ['3m', '3M', 'Water Softeners', '/assets/brands/3m.svg']
].map(([id, name, category, logoUrl], order) => ({ id, name, category, logoUrl, order, authorizedPartner: true, status: 'Active' }));

export const WEBSITE_SERVICES = [
  ['pressure-booster-pumps', 'Pressure Booster Pump Solutions', 'Pressure Pump Solutions', 'VFD and non-VFD pressure pumps for steady water pressure in homes and commercial buildings.', 'Gauge', '/assets/images/grundfos-scala2.jpg'],
  ['vfd-pressure-pumps', 'VFD Pressure Pumps', 'Pressure Pump Solutions', 'Variable frequency drive pressure pumps for controlled pressure across changing water demand.', 'Gauge', '/assets/images/grundfos-cmbe.jpg'],
  ['non-vfd-pressure-pumps', 'Non-VFD Pressure Pumps', 'Pressure Pump Solutions', 'Non-VFD pressure pumps selected for the site and required water demand.', 'Gauge', '/assets/images/grundfos-scala2.jpg'],
  ['domestic-pressure-pumps', 'Domestic Pressure Pumps', 'Pressure Pump Solutions', 'Domestic pressure booster pump selection, installation, repair and servicing.', 'Droplets', '/assets/images/booster-pump-ref.png'],
  ['commercial-pressure-pumps', 'Commercial Pressure Pumps', 'Pressure Pump Solutions', 'Commercial pressure pump sizing and service for building water systems.', 'Gauge', '/assets/images/grundfos-cmbe.jpg'],
  ['pump-models-capacities', 'Pump Models & Capacity Selection', 'Pressure Pump Solutions', 'Guidance to select pump models and capacities for the site and required water demand.', 'Activity', '/assets/images/pump-hero.jpg'],
  ['heat-pump-installation', 'Heat Pump Installation', 'Installation Services', 'Site assessment and professional installation of heat pump water heating systems.', 'Flame', '/assets/images/spark3x-heatpump.jpg'],
  ['ro-plant-installation', 'RO Plant Installation', 'Installation Services', 'Installation and commissioning support for reverse osmosis water treatment plants.', 'Droplets', '/assets/images/wisy-filter.jpg'],
  ['water-softener-installation', 'Water Softener Installation', 'Installation Services', 'Water softener selection, installation and setup for residential and commercial use.', 'Droplets', '/assets/images/3m-softener.jpg'],
  ['rainwater-harvesting', 'Rainwater Harvesting & Storage', 'Installation Services', 'Rainwater filtration and storage system installation for buildings and sites.', 'Droplets', '/assets/images/wisy-filter.jpg'],
  ['solar-water-heater', 'Solar Water Heater Installation', 'Installation Services', 'Solar water heater installation and technical support for homes and businesses.', 'Sun', '/assets/images/vguard-solar.jpg'],
  ['pressure-pump-repair', 'Pressure Pump Repair & Servicing', 'Additional Technical Services', 'Inspection, fault diagnosis, repair and servicing for pressure pump systems.', 'Wrench', '/assets/images/grundfos-cmbe.jpg'],
  ['motor-servicing', 'Pump Motor Servicing', 'Additional Technical Services', 'Technical servicing for pump motors to help maintain reliable operation.', 'Wrench', '/assets/images/grundfos-cmbe.jpg'],
  ['pump-controller-installation', 'Pump Controller Installation', 'Additional Technical Services', 'Pump controller installation and setup for dependable system control.', 'Cpu', '/assets/images/sinicon-controller.jpg'],
  ['water-treatment-solutions', 'Water Treatment Solutions', 'Additional Technical Services', 'Water treatment system guidance for filtration and softening requirements.', 'Droplets', '/assets/images/3m-softener.jpg'],
  ['preventive-maintenance', 'Preventive Maintenance', 'Additional Technical Services', 'Scheduled inspections and preventive maintenance for pumps and water systems.', 'ShieldAlert', '/assets/images/pump-hero.jpg']
].map(([id, title, category, shortDescription, iconName, imageUrl], order) => ({
  id, title, category, shortDescription, description: shortDescription, iconName, icon: iconName, imageUrl, order,
  featured: ['pressure-booster-pumps', 'vfd-pressure-pumps', 'non-vfd-pressure-pumps', 'heat-pump-installation', 'ro-plant-installation', 'water-softener-installation'].includes(id), isActive: true
}));

export const WEBSITE_WHY_CHOOSE_US = [
  { title: 'Authorised Brand Partners', description: 'Access to represented pump, motor, heat pump, rainwater filtration, controller and water softener brands.' },
  { title: 'Residential & Commercial Solutions', description: 'Water system solutions for residential properties, commercial buildings and business requirements across Salem and surrounding areas.' },
  { title: 'Installation & Commissioning', description: 'Professional installation and commissioning support for pumps, RO plants, heat pumps, water softeners and related systems.' },
  { title: 'Repair & Preventive Maintenance', description: 'Reliable pump repair, motor servicing, controller installation and preventive maintenance.' },
  { title: 'Technical Consultation', description: 'Expert assistance with product selection, pump sizing, system requirements and suitable equipment recommendations.' },
  { title: 'Customer Support & Service', description: 'Responsive customer support for service enquiries, maintenance requirements and technical assistance.' }
];

export const seedWebsiteContent = async () => {
  const seedState = mongoose.connection.collection('websiteSeedStates');
  const alreadySeeded = await seedState.findOne({ key: 'initial-website-content' });
  if (alreadySeeded) return;
  const company = {
    companyName: 'TRUE POWER SOLUTIONS',
    description: 'True Power Solutions provides water pump, pressure booster, electric motor, heat pump, solar water heater, rainwater filtration, and water softener solutions for homes and businesses in Salem, Tamil Nadu.',
    logoUrl: '/assets/images/tps-logo.png',
    proprietor: 'A. Loganathan B.E.', email: 'loganengg@gmail.com',
    primaryPhone: '9159787878', secondaryPhone: '9486666645', whatsappNumber: '919159787878',
    address: '99/87, Swarnapuri Annexe, Near ANS Dhiviyam, Omalur Main Road, Kuranguchavadi, Salem - 636 004, Tamil Nadu, India.',
    copyrightText: 'Copyright © 2026 TRUE POWER SOLUTIONS. All rights reserved.',
    footerTagline: 'Authorised Channel Partner - Salem, Tamil Nadu.',
    quickLinks: [
      { name: 'Home', path: '/' }, { name: 'About Us', path: '/about' }, { name: 'Services', path: '/services' },
      { name: 'Brands', path: '/brands' }, { name: 'Products', path: '/products' }, { name: 'Projects', path: '/projects' },
      { name: 'Contact', path: '/contact' }, { name: 'Admin Portal', path: '/admin/login' }
    ],
    footerSections: ['company', 'links', 'brands', 'contact'],
    whyChooseUs: WEBSITE_WHY_CHOOSE_US,
    homepageSections: {
      servicesTitle: 'Certified Installation, Repair & Maintenance', servicesLinkLabel: 'View All Services',
      whyChooseUsTitle: 'Why Customers & Businesses Rely on Us', servicesVisible: true, whyVisible: true,
      heroBadge: 'AUTHORISED CHANNEL PARTNER · SALEM, TAMIL NADU', consultationBadge: 'Technical Consultation · Salem',
      order: { hero: 0, brands: 1, about: 2, services: 3, why: 4, consultation: 5 }
    }
  };
  const currentCompany = await CompanySetting.findOne({ key: 'default' });
  if (!currentCompany) await CompanySetting.create({ key: 'default', ...company });
  else {
    const legacy = {
      proprietor: 'A. LOGANATHAN B.E.',
      address: '99/87, Swarnapuri Annexe, Near ANS Dhivyam, Omalur Main Road, Kuranguchavadi, Salem – 636 004, Tamil Nadu, India.'
    };
    const fill = {};
    for (const [key, value] of Object.entries(company)) {
      const isEmptyCollection = Array.isArray(currentCompany[key]) ? currentCompany[key].length === 0 : currentCompany[key] && typeof currentCompany[key] === 'object' ? Object.keys(currentCompany[key]).length === 0 : false;
      if (!currentCompany[key] || isEmptyCollection || currentCompany[key] === legacy[key]) fill[key] = value;
    }
    if (Object.keys(fill).length) await CompanySetting.updateOne({ _id: currentCompany._id }, { $set: fill });
  }
  for (const brand of WEBSITE_BRANDS) {
    const existing = await Brand.findOne({ $or: [{ id: brand.id }, { name: new RegExp(`^${brand.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }] });
    if (!existing) await Brand.create(brand);
  }
  const categoryNames = [...new Set(WEBSITE_SERVICES.map((service) => service.category))];
  for (const name of categoryNames) {
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
    await ServiceCategory.updateOne({ slug }, { $setOnInsert: { name, slug, status: 'Active' } }, { upsert: true });
  }
  for (const service of WEBSITE_SERVICES) await Service.updateOne({ id: service.id }, { $setOnInsert: service }, { upsert: true });
  await seedState.updateOne({ key: 'initial-website-content' }, { $setOnInsert: { key: 'initial-website-content', seededAt: new Date() } }, { upsert: true });
};

const run = async () => {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is required to seed website content.');
  await mongoose.connect(process.env.MONGODB_URI, { dbName: 'true_power_solutions' });
  await seedWebsiteContent();
  console.log(`Website content seeded: ${WEBSITE_BRANDS.length} brands, ${WEBSITE_SERVICES.length} services.`);
  await mongoose.disconnect();
};

if (process.argv[1]?.replace(/\\/g, '/').endsWith('/seeders/websiteContentSeeder.js')) run().catch(async (error) => {
  console.error(error.message);
  await mongoose.disconnect();
  process.exitCode = 1;
});
