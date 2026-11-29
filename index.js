import express from 'express'; // web server framework
import cors from 'cors'; // lets the Next.js client call this server
import 'dotenv/config'; // loads values from the .env file
import crypto from 'node:crypto'; // used for safe string compare (admin code)
import jwt from 'jsonwebtoken'; // checks the login token
import Stripe from 'stripe'; // Stripe payment library
import { MongoClient, ObjectId } from 'mongodb'; // MongoDB driver


// =====================================
// 1. APP CONFIGURATION
// =====================================

const app = express(); // create the server app
const port = process.env.PORT || 5000; // server port (default 5000)
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY); // Stripe client with secret key
const CLIENT_URL = (process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/$/, ''); // client address, no trailing slash


// =====================================================
// 2. CONSTANTS
// =====================================================

// Allowed equipment categories
const CATEGORIES = [
    'Construction Equipment',
    'Photography Equipment',
    'Vehicles & Transportation',
    'Agriculture Equipment',
    'Electronics',
    'Event Equipment',
];

const RENTAL_TYPES = ['Daily', 'Weekly', 'Monthly']; // allowed rental types
const ROLES = ['customer', 'owner', 'admin']; // allowed user roles
const EQUIPMENT_STATUSES = ['pending', 'approved', 'rejected']; // equipment approval states

// How many days make one "unit" for each rental type (used for price)
const DAYS_PER_UNIT = { Daily: 1, Weekly: 7, Monthly: 30 };

// Each customer gets 3 free rentals every month
const FREE_RENTALS_PER_MONTH = 3;

const DAY_MS = 24 * 60 * 60 * 1000; // milliseconds in one day



// middleware
app.use(express.json());
app.use(cors({
  origin: [
    "https://gearloop-client-liart.vercel.app",
    /^https:\/\/gearloop-client-.*\.vercel\.app$/,
    "http://localhost:3000",
  ],
  credentials: true,
}));


// =====================================================
// 3. MONGODB CONNECTION
// What it does: connects to Atlas, makes collections and indexes
// Why: keep credentials in .env, not in code
// =====================================================

const client = new MongoClient(`mongodb://${process.env.DB_USER}:${process.env.DB_PASSWORD}@ac-sokyfvi-shard-00-00.fnqgawu.mongodb.net:27017,ac-sokyfvi-shard-00-01.fnqgawu.mongodb.net:27017,ac-sokyfvi-shard-00-02.fnqgawu.mongodb.net:27017/?ssl=true&replicaSet=atlas-7ghrx6-shard-0&authSource=admin`);
await client.connect(); // connect before the server starts
console.log('You successfully connected to MongoDB!');

const database = client.db(process.env.DB_NAME || 'gearloopdb'); // choose the database

// 'user' collection is created by Better Auth; the role field lives here
const users = database.collection('user');
const equipment = database.collection('equipment'); // all equipment
const bookings = database.collection('bookings'); // all bookings
const favorites = database.collection('favorites'); // saved equipment per user
const payments = database.collection('payments'); // Stripe payment records
const reviews = database.collection('reviews'); // customer reviews

// Indexes: make search fast and stop duplicates
await equipment.createIndex({ status: 1, category: 1 }); // fast filter by status and category
await equipment.createIndex({ ownerEmail: 1 }); // fast "my equipment" lookup
await favorites.createIndex({ userEmail: 1, equipmentId: 1 }, { unique: true }); // no duplicate favorite
await bookings.createIndex({ equipmentId: 1, startDate: 1, endDate: 1 }); // fast availability check
await bookings.createIndex({ customerEmail: 1 }); // fast "my rentals" lookup
await bookings.createIndex({ ownerEmail: 1 }); // fast owner bookings lookup

// Stops two bookings from the same Stripe session
// (free bookings have no session id, so we use a partial index)
await bookings.createIndex(
    { stripeSessionId: 1 },
    { unique: true, partialFilterExpression: { stripeSessionId: { $type: 'string' } } }
);
await payments.createIndex(
    { sessionId: 1 },
    { unique: true, partialFilterExpression: { sessionId: { $type: 'string' } } }
);


// =====================================================
// 4. HELPERS
// =====================================================

// Catches errors in async routes so the server does not crash
const handle = (fn) => (req, res, next) =>
    Promise.resolve(fn(req, res, next)).catch(next);

const isId = (value) => typeof value === 'string' && /^[0-9a-fA-F]{24}$/.test(value); // is it a valid Mongo id?
const str = (value) => (typeof value === 'string' ? value.trim() : ''); // safe trimmed string
const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); // makes user text safe for regex search
const roleOf = (user) => user?.role || 'customer'; // default role is customer

// "YYYY-MM-DD" -> Date (UTC midnight). Returns null if the date is wrong
const parseDay = (value) => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null; // wrong format
    const date = new Date(`${value}T00:00:00.000Z`);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) return null; // fake date like 2026-02-31
    return date;
};

const todayUTC = () => parseDay(new Date().toISOString().slice(0, 10)); // today at UTC midnight

const countDays = (start, end) => Math.round((end - start) / DAY_MS) + 1; // days including the last day

// Total price = units x price x quantity
const calcPrice = (item, days, quantity) => {
    const units = Math.ceil(days / (DAYS_PER_UNIT[item.rentalType] || 1)); // round up to full units
    return Math.round(units * Number(item.rentalPrice) * quantity * 100) / 100; // keep 2 decimals
};

const monthKey = (date) => date.toISOString().slice(0, 7); // "2026-11"

// "2026-11" -> "Nov 2026" (for charts)
const monthLabel = (ym) => {
    const [year, month] = ym.split('-').map(Number);
    return new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString('en-US', {
        month: 'short',
        year: 'numeric',
        timeZone: 'UTC',
    });
};

// Only safe user fields are sent to the client
const publicProfile = (user) => ({
    _id: user._id,
    name: user.name,
    email: user.email,
    image: user.image || '',
    role: roleOf(user),
    phone: user.phone || '',
    address: user.address || '',
    createdAt: user.createdAt,
});

// How many units are already booked in this date range (last day included)
const bookedQuantity = async (equipmentId, start, end) => {
    const rows = await bookings
        .aggregate([
            {
                $match: {
                    equipmentId,
                    bookingStatus: 'Confirmed',
                    startDate: { $lte: end }, // starts before our end
                    endDate: { $gte: start }, // ends after our start (means dates overlap)
                },
            },
            { $group: { _id: null, quantity: { $sum: '$quantity' } } }, // add up quantities
        ])
        .toArray();
    return rows[0]?.quantity || 0;
};

// How many free rentals this customer already used this month
const getRentalUsage = async (email) => {
    const now = new Date();
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)); // first day of this month
    const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)); // first day of next month

    const used = await bookings.countDocuments({
        customerEmail: email,
        paymentStatus: 'FREE',
        bookingStatus: { $ne: 'Cancelled' }, // cancelled ones do not count
        createdAt: { $gte: from, $lt: to },
    });

    const remaining = Math.max(0, FREE_RENTALS_PER_MONTH - used);
    return {
        success: true,
        month: monthKey(now),
        used,
        remaining,
        paymentRequired: remaining === 0, // no free rental left, so pay
    };
};

// Builds one booking document (used for both free and paid bookings)
const buildBooking = ({
    item,
    customer,
    start,
    end,
    quantity,
    phone,
    address,
    notes,
    totalAmount,
    paymentStatus,
    stripeSessionId,
}) => {
    const doc = {
        equipmentId: String(item._id),
        equipmentName: item.name,
        equipmentImage: item.image || '',
        customerEmail: customer.email,
        customerName: customer.name || '',
        customerPhone: phone,
        ownerEmail: item.ownerEmail,
        ownerName: item.ownerName || '',
        startDate: start,
        endDate: end,
        days: countDays(start, end),
        quantity,
        totalAmount,
        address,
        notes,
        paymentStatus,
        bookingStatus: 'Confirmed',
        createdAt: new Date(),
    };
    if (stripeSessionId) doc.stripeSessionId = stripeSessionId; // only paid bookings have this
    return doc;
};

// The ONLY place that creates a booking after a successful Stripe payment.
// Both the webhook and the by-session route call it, so calling twice still makes one booking.
const createBookingFromSession = async (session) => {
    if (session.payment_status !== 'paid') return null; // not paid yet

    const existing = await bookings.findOne({ stripeSessionId: session.id });
    if (existing) return existing; // booking already made

    const m = session.metadata || {}; // booking info we saved when creating the session
    if (m.type !== 'booking' || !isId(m.equipmentId)) {
        const err = new Error('This payment has no booking details');
        err.code = 'NO_METADATA';
        throw err;
    }

    const item = await equipment.findOne({ _id: new ObjectId(m.equipmentId) });
    const customer = await users.findOne({ email: m.customerEmail });
    const start = parseDay(m.startDate);
    const end = parseDay(m.endDate);
    if (!item || !customer || !start || !end) {
        const err = new Error('Booking details are incomplete');
        err.code = 'NO_METADATA';
        throw err;
    }

    const doc = buildBooking({
        item,
        customer,
        start,
        end,
        quantity: Number(m.quantity) || 1,
        phone: m.phone || '',
        address: m.address || '',
        notes: m.notes || '',
        totalAmount: (session.amount_total || 0) / 100, // Stripe amount is in cents
        paymentStatus: 'PAID',
        stripeSessionId: session.id,
    });

    try {
        const result = await bookings.insertOne(doc);
        doc._id = result.insertedId;
    } catch (e) {
        if (e.code === 11000) return bookings.findOne({ stripeSessionId: session.id }); // duplicate: use the old one
        throw e;
    }

    // Save a payment record (upsert avoids duplicates)
    await payments.updateOne(
        { sessionId: session.id },
        {
            $setOnInsert: {
                sessionId: session.id,
                paymentIntent: session.payment_intent || null,
                customerEmail: m.customerEmail,
                bookingId: String(doc._id),
                amount: (session.amount_total || 0) / 100,
                currency: session.currency,
                status: 'PAID',
                createdAt: new Date(),
            },
        },
        { upsert: true }
    );

    return doc;
};

// Filter for the public equipment list (only approved items)
const buildEquipmentFilter = (q, skip = []) => {
    const filter = { status: 'approved' };
    const search = str(q.search);

    if (search) {
        const regex = new RegExp(escapeRegex(search), 'i'); // case-insensitive search
        filter.$or = [{ name: regex }, { location: regex }, { category: regex }];
    }
    if (!skip.includes('category') && CATEGORIES.includes(q.category)) {
        filter.category = q.category;
    }
    if (!skip.includes('rentalType') && RENTAL_TYPES.includes(q.rentalType)) {
        filter.rentalType = q.rentalType;
    }
    return filter;
};

// Checks the data from the owner's equipment form
const readEquipmentBody = (body = {}) => {
    const data = {
        name: str(body.name),
        description: str(body.description),
        category: str(body.category),
        location: str(body.location),
        rentalPrice: Number(body.rentalPrice),
        rentalType: str(body.rentalType),
        quantity: Number(body.quantity),
        condition: str(body.condition),
        brand: str(body.brand),
        model: str(body.model),
        image: str(body.image),
        terms: str(body.terms),
    };

    if (!data.name || !data.description || !data.location || !data.image) {
        return { error: 'Please fill in all required fields' };
    }
    if (!CATEGORIES.includes(data.category)) return { error: 'Invalid category' };
    if (!RENTAL_TYPES.includes(data.rentalType)) return { error: 'Invalid rental type' };
    if (!(data.rentalPrice > 0)) return { error: 'Price must be greater than 0' };
    if (!Number.isInteger(data.quantity) || data.quantity < 1) {
        return { error: 'Quantity must be at least 1' };
    }
    return { data };
};

// Bookings and money per month (last 6 months), used for charts
const monthlyStats = async (match) => {
    const rows = await bookings
        .aggregate([
            { $match: { ...match, createdAt: { $exists: true, $ne: null } } },
            {
                $group: {
                    _id: { $dateToString: { format: '%Y-%m', date: { $toDate: '$createdAt' } } }, // group by month
                    bookings: { $sum: 1 },
                    revenue: { $sum: '$totalAmount' },
                },
            },
            { $sort: { _id: 1 } }, // oldest month first
        ])
        .toArray();

    return rows
        .filter((r) => r._id)
        .slice(-6) // keep only the last 6 months
        .map((r) => ({
            month: monthLabel(r._id),
            bookings: r.bookings,
            revenue: Math.round(r.revenue * 100) / 100,
        }));
};

// Adds up totalAmount for matching bookings
const sumAmount = async (match) => {
    const rows = await bookings
        .aggregate([{ $match: match }, { $group: { _id: null, total: { $sum: '$totalAmount' } } }])
        .toArray();
    return Math.round((rows[0]?.total || 0) * 100) / 100;
};


// =====================================================
// 5. STRIPE WEBHOOK
// Important: this must come BEFORE express.json() (it needs the raw body)
// On localhost run: stripe listen --forward-to localhost:5000/webhook
// Even without webhook, the payment-success page verifies with Stripe and makes the booking
// =====================================================

const webhookHandler = async (req, res) => {
    let event;
    try {
        // Check the request really came from Stripe
        event = stripe.webhooks.constructEvent(
            req.body,
            req.headers['stripe-signature'],
            process.env.STRIPE_WEBHOOK_SECRET
        );
    } catch (err) {
        console.error('Webhook signature error:', err.message);
        return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    // Payment finished: create the booking
    if (
        event.type === 'checkout.session.completed' ||
        event.type === 'checkout.session.async_payment_succeeded'
    ) {
        try {
            await createBookingFromSession(event.data.object);
        } catch (err) {
            console.error('Webhook booking error:', err.message);
            // If booking info is missing, retrying is useless
            if (err.code !== 'NO_METADATA') return res.status(500).send('Failed');
        }
    }

    res.send({ received: true }); // tell Stripe we got it
};

app.post('/webhook', express.raw({ type: 'application/json' }), handle(webhookHandler)); // webhook URL 1
app.post('/payments/webhook', express.raw({ type: 'application/json' }), handle(webhookHandler)); // webhook URL 2


// =====================================================
// 6. MIDDLEWARE
// =====================================================

app.use(cors({ origin: [CLIENT_URL, 'http://localhost:3000'], credentials: true })); // allow the client site
app.use(express.json()); // read JSON request bodies

// Gets the token from "Authorization: Bearer <token>"
const readToken = (req) => {
    const header = req.headers.authorization || '';
    return header.startsWith('Bearer ') ? header.slice(7) : null;
};

// If the token is good, sets req.user = { email }
const verifyToken = (req, res, next) => {
    const token = readToken(req);
    if (!token) return res.status(401).send({ message: 'Please sign in' });

    jwt.verify(token, process.env.JWT_SECRET, (err, decoded) => {
        if (err || !decoded?.email) {
            return res.status(401).send({ message: 'Your session has expired. Please sign in again.' });
        }
        req.user = { email: decoded.email };
        next();
    });
};

// Sets the user if logged in, but lets guests continue too
const optionalAuth = (req, res, next) => {
    const token = readToken(req);
    if (token) {
        try {
            const decoded = jwt.verify(token, process.env.JWT_SECRET);
            if (decoded?.email) req.user = { email: decoded.email };
        } catch {
            // treat as guest
        }
    }
    next();
};

// Role is always read from the database, never trusted from the token
const verifyRole = (...allowed) =>
    handle(async (req, res, next) => {
        const user = await users.findOne({ email: req.user.email });
        if (!user || !allowed.includes(roleOf(user))) {
            return res.status(403).send({ message: 'You do not have permission to do this' });
        }
        req.dbUser = user; // keep the user for the next handler
        next();
    });


// =====================================================
// 7. BASIC + USERS
// =====================================================

app.get('/', (req, res) => res.send('GearLoop server is running')); // simple health check

// My own profile (Navbar, dashboard guard, profile page)
app.get(
    '/users/me',
    verifyToken,
    handle(async (req, res) => {
        const user = await users.findOne({ email: req.user.email });
        if (!user) return res.status(404).send({ message: 'User not found' });
        res.send(publicProfile(user));
    })
);

// Update my own profile
app.patch(
    '/users/me',
    verifyToken,
    handle(async (req, res) => {
        const name = str(req.body?.name);
        if (!name) return res.status(400).send({ message: 'Name is required' });

        const result = await users.updateOne(
            { email: req.user.email },
            {
                $set: {
                    name,
                    image: str(req.body?.image),
                    phone: str(req.body?.phone),
                    address: str(req.body?.address),
                    updatedAt: new Date(),
                },
            }
        );
        if (result.matchedCount === 0) return res.status(404).send({ message: 'User not found' });

        const user = await users.findOne({ email: req.user.email });
        res.send(publicProfile(user));
    })
);

// If the user gives the right admin code at signup, the account becomes admin
app.post(
    '/users/claim-admin',
    verifyToken,
    handle(async (req, res) => {
        const secret =
            process.env.ADMIN_CODE ||
            process.env.ADMIN_ACCESS_CODE ||
            process.env.ADMIN_SECRET_CODE;
        if (!secret) {
            return res.status(500).send({ message: 'Admin code is not set on the server' });
        }

        const given = Buffer.from(str(req.body?.code));
        const expected = Buffer.from(secret);
        // timingSafeEqual stops timing attacks; lengths must match first
        const ok = given.length === expected.length && crypto.timingSafeEqual(given, expected);
        if (!ok) return res.status(403).send({ message: 'Invalid admin code' });

        await users.updateOne({ email: req.user.email }, { $set: { role: 'admin' } });
        res.send({ message: 'You are now an admin' });
    })
);

// New Google user picks Owner: change customer -> owner (never touches admin)
// Google signup card: switch between customer and owner (admin is never changed here)
app.post(
    '/users/set-role',
    verifyToken,
    handle(async (req, res) => {
        const role = req.body?.role;

        // only these two roles can be chosen from the card
        if (!['customer', 'owner'].includes(role)) {
            return res.status(400).send({ message: 'Invalid role' });
        }

        // role: { $ne: 'admin' } protects admin accounts from being downgraded
        const result = await users.updateOne(
            { email: req.user.email, role: { $ne: 'admin' } },
            { $set: { role } }
        );

        res.send({ success: true, changed: result.modifiedCount === 1 });
    })
);

// Admin: all users (search by name or email)
app.get(
    '/users',
    verifyToken,
    verifyRole('admin'),
    handle(async (req, res) => {
        const search = str(req.query.search);
        const filter = {};
        if (search) {
            const regex = new RegExp(escapeRegex(search), 'i');
            filter.$or = [{ name: regex }, { email: regex }];
        }
        const list = await users.find(filter).sort({ createdAt: -1 }).limit(200).toArray();
        res.send(list.map(publicProfile));
    })
);

// Admin: change a user's role
app.patch(
    '/users/:id/role',
    verifyToken,
    verifyRole('admin'),
    handle(async (req, res) => {
        const { role } = req.body || {};
        if (!ROLES.includes(role)) return res.status(400).send({ message: 'Invalid role' });
        if (!isId(req.params.id)) return res.status(400).send({ message: 'Invalid user id' });

        // Better Auth id can be an ObjectId or a string, so we try both
        const filter = { $or: [{ _id: new ObjectId(req.params.id) }, { _id: req.params.id }] };
        const target = await users.findOne(filter);
        if (!target) return res.status(404).send({ message: 'User not found' });
        if (target.email === req.user.email) {
            return res.status(400).send({ message: 'You cannot change your own role' });
        }

        await users.updateOne({ _id: target._id }, { $set: { role } });
        res.send({ message: 'Role updated' });
    })
);


// =====================================================
// 8. EQUIPMENT
// (/equipment/counts, /featured, /mine must stay BEFORE /equipment/:id)
// =====================================================

// Public list: search, category, rentalType, sort, page, limit
app.get(
    '/equipment',
    handle(async (req, res) => {
        const filter = buildEquipmentFilter(req.query);
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 9)); // max 50 per page

        const sorts = {
            recent: { createdAt: -1, _id: -1 },
            price_asc: { rentalPrice: 1, _id: 1 },
            price_desc: { rentalPrice: -1, _id: 1 },
        };
        const sort = sorts[req.query.sort] || sorts.recent;

        const total = await equipment.countDocuments(filter);
        const items = await equipment
            .find(filter)
            .sort(sort)
            .skip((page - 1) * limit) // skip earlier pages
            .limit(limit)
            .toArray();

        res.send({ items, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) });
    })
);

// Numbers shown beside the filters
app.get(
    '/equipment/counts',
    handle(async (req, res) => {
        // Count items grouped by one field, ignoring that field's own filter
        const countBy = async (field, skipKey) => {
            const rows = await equipment
                .aggregate([
                    { $match: buildEquipmentFilter(req.query, [skipKey]) },
                    { $group: { _id: `$${field}`, count: { $sum: 1 } } },
                ])
                .toArray();
            return Object.fromEntries(rows.map((r) => [r._id, r.count]));
        };

        const category = await countBy('category', 'category');
        const rentalType = await countBy('rentalType', 'rentalType');

        res.send({
            category: Object.fromEntries(CATEGORIES.map((c) => [c, category[c] || 0])), // 0 if none
            rentalType: Object.fromEntries(RENTAL_TYPES.map((t) => [t, rentalType[t] || 0])),
        });
    })
);

// Home page: latest 6 approved items
app.get(
    '/equipment/featured',
    handle(async (req, res) => {
        const items = await equipment
            .find({ status: 'approved' })
            .sort({ createdAt: -1 })
            .limit(6)
            .toArray();
        res.send(items);
    })
);

// Owner: all of my own equipment
app.get(
    '/equipment/mine',
    verifyToken,
    verifyRole('owner', 'admin'),
    handle(async (req, res) => {
        const items = await equipment
            .find({ ownerEmail: req.user.email })
            .sort({ createdAt: -1 })
            .toArray();
        res.send(items);
    })
);

// Details: everyone sees approved items; others only for the owner or admin
app.get(
    '/equipment/:id',
    optionalAuth,
    handle(async (req, res) => {
        if (!isId(req.params.id)) return res.status(400).send({ message: 'Invalid id' });

        const item = await equipment.findOne({ _id: new ObjectId(req.params.id) });
        if (!item) return res.status(404).send({ message: 'Equipment not found' });

        if (item.status !== 'approved') {
            let allowed = false;
            if (req.user) {
                if (req.user.email === item.ownerEmail) {
                    allowed = true; // owner can see own item
                } else {
                    const viewer = await users.findOne({ email: req.user.email });
                    allowed = roleOf(viewer) === 'admin'; // admin can see all
                }
            }
            if (!allowed) return res.status(404).send({ message: 'Equipment not found' }); // hide it
        }

        res.send(item);
    })
);

// Add new equipment (admin items are auto-approved)
app.post(
    '/equipment',
    verifyToken,
    verifyRole('owner', 'admin'),
    handle(async (req, res) => {
        const { data, error } = readEquipmentBody(req.body);
        if (error) return res.status(400).send({ message: error });

        const doc = {
            ...data,
            status: roleOf(req.dbUser) === 'admin' ? 'approved' : 'pending',
            ownerEmail: req.user.email,
            ownerName: req.dbUser.name || '',
            ownerImage: req.dbUser.image || '',
            createdAt: new Date(),
        };
        const result = await equipment.insertOne(doc);
        res.status(201).send({ message: 'Equipment added', _id: result.insertedId });
    })
);

// Edit equipment (owner only edits own; admin edits any)
app.patch(
    '/equipment/:id',
    verifyToken,
    verifyRole('owner', 'admin'),
    handle(async (req, res) => {
        if (!isId(req.params.id)) return res.status(400).send({ message: 'Invalid id' });

        const { data, error } = readEquipmentBody(req.body);
        if (error) return res.status(400).send({ message: error });

        const filter = { _id: new ObjectId(req.params.id) };
        if (roleOf(req.dbUser) !== 'admin') filter.ownerEmail = req.user.email; // owner limit

        const result = await equipment.updateOne(filter, { $set: { ...data, updatedAt: new Date() } });
        if (result.matchedCount === 0) {
            return res.status(404).send({ message: 'Equipment not found' });
        }
        res.send({ message: 'Equipment updated' });
    })
);

// Delete equipment (owner only deletes own; admin deletes any)
app.delete(
    '/equipment/:id',
    verifyToken,
    verifyRole('owner', 'admin'),
    handle(async (req, res) => {
        if (!isId(req.params.id)) return res.status(400).send({ message: 'Invalid id' });

        const filter = { _id: new ObjectId(req.params.id) };
        if (roleOf(req.dbUser) !== 'admin') filter.ownerEmail = req.user.email; // owner limit

        const result = await equipment.deleteOne(filter);
        if (result.deletedCount === 0) {
            return res.status(404).send({ message: 'Equipment not found' });
        }
        await favorites.deleteMany({ equipmentId: req.params.id }); // clean up saved favorites
        res.send({ message: 'Equipment deleted' });
    })
);

// Admin: approve or reject equipment
app.patch(
    '/equipment/:id/status',
    verifyToken,
    verifyRole('admin'),
    handle(async (req, res) => {
        const { status } = req.body || {};
        if (!EQUIPMENT_STATUSES.includes(status)) {
            return res.status(400).send({ message: 'Invalid status' });
        }
        if (!isId(req.params.id)) return res.status(400).send({ message: 'Invalid id' });

        const result = await equipment.updateOne(
            { _id: new ObjectId(req.params.id) },
            { $set: { status } }
        );
        if (result.matchedCount === 0) {
            return res.status(404).send({ message: 'Equipment not found' });
        }
        res.send({ message: 'Status updated' });
    })
);

// Admin: equipment list by status
app.get(
    '/admin/equipment',
    verifyToken,
    verifyRole('admin'),
    handle(async (req, res) => {
        const filter = EQUIPMENT_STATUSES.includes(req.query.status)
            ? { status: req.query.status }
            : {}; // no status means show all
        res.send(await equipment.find(filter).sort({ createdAt: -1 }).toArray());
    })
);


// =====================================================
// 9. FAVORITES
// =====================================================

// My favorites, with equipment details added
app.get(
    '/favorites',
    verifyToken,
    handle(async (req, res) => {
        const favs = await favorites
            .find({ userEmail: req.user.email })
            .sort({ createdAt: -1 })
            .toArray();

        const ids = favs.filter((f) => isId(f.equipmentId)).map((f) => new ObjectId(f.equipmentId));
        const items = await equipment.find({ _id: { $in: ids } }).toArray(); // load all items at once
        const byId = new Map(items.map((i) => [String(i._id), i])); // quick lookup by id

        res.send(
            favs
                .filter((f) => byId.has(f.equipmentId)) // skip deleted equipment
                .map((f) => {
                    const e = byId.get(f.equipmentId);
                    return {
                        _id: f._id,
                        equipmentId: f.equipmentId,
                        equipment: {
                            _id: e._id,
                            name: e.name,
                            category: e.category,
                            image: e.image,
                            location: e.location,
                            rentalPrice: e.rentalPrice,
                            rentalType: e.rentalType,
                        },
                    };
                })
        );
    })
);

// Is this equipment already in my favorites?
app.get(
    '/favorites/check',
    verifyToken,
    handle(async (req, res) => {
        const found = await favorites.findOne({
            userEmail: req.user.email,
            equipmentId: str(req.query.equipmentId),
        });
        res.send({ favorite: Boolean(found) });
    })
);

// Add to favorites
app.post(
    '/favorites',
    verifyToken,
    handle(async (req, res) => {
        const equipmentId = str(req.body?.equipmentId);
        if (!isId(equipmentId)) return res.status(400).send({ message: 'Invalid equipment id' });

        const item = await equipment.findOne({ _id: new ObjectId(equipmentId) });
        if (!item) return res.status(404).send({ message: 'Equipment not found' });

        try {
            await favorites.insertOne({
                userEmail: req.user.email,
                equipmentId,
                createdAt: new Date(),
            });
        } catch (e) {
            if (e.code !== 11000) throw e; // already a favorite is fine
        }
        res.send({ message: 'Added to favorites' });
    })
);

// Remove from favorites
app.delete(
    '/favorites/:equipmentId',
    verifyToken,
    handle(async (req, res) => {
        await favorites.deleteOne({
            userEmail: req.user.email,
            equipmentId: req.params.equipmentId,
        });
        res.send({ message: 'Removed from favorites' });
    })
);


// =====================================================
// 10. BOOKINGS & PAYMENTS
// =====================================================

// How many free rentals are left this month
app.get(
    '/payments/booking/usage',
    verifyToken,
    handle(async (req, res) => {
        res.send(await getRentalUsage(req.user.email));
    })
);

// Start a booking:
//   free rental left -> direct Confirmed booking  -> { success, free: true }
//   no free left     -> Stripe Checkout           -> { success, free: false, paymentUrl }
app.post(
    '/payments/booking/initiate',
    verifyToken,
    verifyRole('customer'),
    handle(async (req, res) => {
        const body = req.body || {};
        const equipmentId = str(body.equipmentId);
        const start = parseDay(body.startDate);
        const end = parseDay(body.endDate);
        const quantity = Number(body.quantity);
        const phone = str(body.phone);
        const address = str(body.address);
        const notes = str(body.notes).slice(0, 400); // limit notes length

        // Check the input first
        if (!isId(equipmentId)) return res.status(400).send({ message: 'Invalid equipment' });
        if (!start || !end) return res.status(400).send({ message: 'Please choose valid dates' });
        if (end < start) return res.status(400).send({ message: 'End date must be after start date' });
        if (start < todayUTC()) {
            return res.status(400).send({ message: 'Start date cannot be in the past' });
        }
        if (!Number.isInteger(quantity) || quantity < 1) {
            return res.status(400).send({ message: 'Quantity must be at least 1' });
        }
        if (!phone || !address) {
            return res.status(400).send({ message: 'Phone and address are required' });
        }

        // Check the equipment
        const item = await equipment.findOne({ _id: new ObjectId(equipmentId), status: 'approved' });
        if (!item) return res.status(404).send({ message: 'Equipment not found' });
        if (item.ownerEmail === req.user.email) {
            return res.status(400).send({ message: 'You cannot rent your own equipment' });
        }
        if (quantity > item.quantity) {
            return res.status(400).send({ message: `Only ${item.quantity} available` });
        }

        // Check that enough units are free on these dates
        const taken = await bookedQuantity(equipmentId, start, end);
        if (taken + quantity > item.quantity) {
            return res
                .status(409)
                .send({ message: 'Not enough units available for these dates' });
        }

        const days = countDays(start, end);
        const total = calcPrice(item, days, quantity);
        const usage = await getRentalUsage(req.user.email);

        // ---------- Free rental ----------
        if (usage.remaining > 0) {
            await bookings.insertOne(
                buildBooking({
                    item,
                    customer: req.dbUser,
                    start,
                    end,
                    quantity,
                    phone,
                    address,
                    notes,
                    totalAmount: 0, // free, so no money
                    paymentStatus: 'FREE',
                })
            );
            return res.send({ success: true, free: true, message: 'Booking confirmed' });
        }

        // ---------- Paid rental: Stripe Checkout ----------
        if (total < 0.5) {
            return res.status(400).send({ message: 'Minimum payment amount is $0.50' }); // Stripe minimum
        }

        const session = await stripe.checkout.sessions.create({
            // One-time payment (not a subscription)
            mode: 'payment',

            // FIX: Stripe removed "payment_method_types", so we use the new name.
            // This keeps only card payment on the checkout page.
            

            // Fills the email box on the Stripe page
            customer_email: req.user.email,

            // What the customer is paying for
            line_items: [
                {
                    price_data: {
                        currency: 'usd',
                        product_data: {
                            name: item.name, // shown on the Stripe page
                            description: `${days} day(s) x ${quantity} unit(s)`,
                        },
                        unit_amount: Math.round(total * 100), // Stripe wants cents
                    },
                    quantity: 1,
                },
            ],

            // Booking info saved on the session, needed to create the booking after payment
            metadata: {
                type: 'booking',
                equipmentId,
                customerEmail: req.user.email,
                startDate: body.startDate,
                endDate: body.endDate,
                quantity: String(quantity), // metadata values must be strings
                phone: phone.slice(0, 100),
                address: address.slice(0, 400),
                notes,
            },

            // Where Stripe sends the user after paying or cancelling
            success_url: `${CLIENT_URL}/payment-success?session_id={CHECKOUT_SESSION_ID}`,
            cancel_url: `${CLIENT_URL}/equipment/${equipmentId}`,
        });

        res.send({ success: true, free: false, paymentUrl: session.url }); // client redirects to this URL
    })
);

// The payment-success page calls this (every 2 seconds, up to 10 times).
// If the booking is missing, we verify with Stripe and create it, so it works without webhook.
app.get(
    '/bookings/by-session/:sessionId',
    verifyToken,
    handle(async (req, res) => {
        const { sessionId } = req.params;

        let booking = await bookings.findOne({
            stripeSessionId: sessionId,
            customerEmail: req.user.email,
        });

        if (!booking) {
            let session;
            try {
                session = await stripe.checkout.sessions.retrieve(sessionId); // ask Stripe directly
            } catch {
                return res.status(404).send({ message: 'Payment not found' });
            }

            // Nobody can use another person's payment
            if (session.metadata?.customerEmail !== req.user.email) {
                return res.status(404).send({ message: 'Payment not found' });
            }
            if (session.payment_status !== 'paid') {
                return res.status(404).send({ message: 'Payment not completed yet' });
            }

            try {
                booking = await createBookingFromSession(session);
            } catch (err) {
                if (err.code === 'NO_METADATA') {
                    return res.status(422).send({ message: err.message });
                }
                throw err;
            }
        }

        if (!booking) return res.status(404).send({ message: 'Booking not ready yet' });

        // Send only what the success page needs
        res.send({
            _id: booking._id,
            equipmentName: booking.equipmentName,
            startDate: booking.startDate,
            endDate: booking.endDate,
            days: booking.days,
            quantity: booking.quantity,
            totalAmount: booking.totalAmount,
            bookingStatus: booking.bookingStatus,
        });
    })
);

// My Rentals (customer)
app.get(
    '/bookings/mine',
    verifyToken,
    handle(async (req, res) => {
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
        const filter = { customerEmail: req.user.email };

        const total = await bookings.countDocuments(filter);
        const items = await bookings
            .find(filter)
            .sort({ createdAt: -1 })
            .skip((page - 1) * limit)
            .limit(limit)
            .toArray();

        res.send({ total, page, limit, items });
    })
);

// Owner: all bookings of my equipment
app.get(
    '/bookings/owner',
    verifyToken,
    verifyRole('owner', 'admin'),
    handle(async (req, res) => {
        res.send(
            await bookings.find({ ownerEmail: req.user.email }).sort({ createdAt: -1 }).toArray()
        );
    })
);

// Admin: all bookings
app.get(
    '/admin/bookings',
    verifyToken,
    verifyRole('admin'),
    handle(async (req, res) => {
        res.send(await bookings.find().sort({ createdAt: -1 }).toArray());
    })
);

// Mark a booking Completed or Cancelled (admin: any, owner: only own)
app.patch(
    '/bookings/:id/status',
    verifyToken,
    verifyRole('owner', 'admin'),
    handle(async (req, res) => {
        const { status } = req.body || {};
        if (!['Completed', 'Cancelled'].includes(status)) {
            return res.status(400).send({ message: 'Invalid status' });
        }
        if (!isId(req.params.id)) return res.status(400).send({ message: 'Invalid booking id' });

        const booking = await bookings.findOne({ _id: new ObjectId(req.params.id) });
        if (!booking) return res.status(404).send({ message: 'Booking not found' });

        if (roleOf(req.dbUser) !== 'admin' && booking.ownerEmail !== req.user.email) {
            return res.status(403).send({ message: 'This is not your booking' });
        }
        if (booking.bookingStatus !== 'Confirmed') {
            return res
                .status(400)
                .send({ message: `Booking is already ${booking.bookingStatus}` }); // can change only once
        }

        await bookings.updateOne(
            { _id: booking._id },
            { $set: { bookingStatus: status, updatedAt: new Date() } }
        );
        res.send({ message: `Booking marked as ${status}` });
    })
);


// =====================================================
// 11. REVIEWS
// =====================================================

// Reviews for the home page (public)
app.get(
    '/reviews',
    handle(async (req, res) => {
        const list = await reviews.find().sort({ createdAt: -1 }).limit(20).toArray();
        res.send(
            list.map((r) => ({
                _id: r._id,
                name: r.name,
                image: r.image || '',
                rating: r.rating,
                comment: r.comment,
            }))
        );
    })
);

// Add a review (customer only)
app.post(
    '/reviews',
    verifyToken,
    verifyRole('customer'),
    handle(async (req, res) => {
        const rating = Number(req.body?.rating);
        const comment = str(req.body?.comment);

        if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
            return res.status(400).send({ message: 'Rating must be 1 to 5' });
        }
        if (comment.length < 5) {
            return res.status(400).send({ message: 'Comment must be at least 5 characters' });
        }

        const result = await reviews.insertOne({
            userEmail: req.user.email,
            name: req.dbUser.name || 'Customer',
            image: req.dbUser.image || '',
            rating,
            comment: comment.slice(0, 1000), // limit comment length
            createdAt: new Date(),
        });

        res.status(201).send({
            message: 'Review added',
            review: { _id: result.insertedId, rating, comment },
        });
    })
);


// =====================================================
// 12. ANALYTICS
// =====================================================

// Admin dashboard numbers and chart data
app.get(
    '/analytics/admin',
    verifyToken,
    verifyRole('admin'),
    handle(async (req, res) => {
        const active = { bookingStatus: { $ne: 'Cancelled' } }; // ignore cancelled bookings

        const [totalUsers, totalEquipment, totalBookings, pendingApprovals, completedRentals] =
            await Promise.all([
                users.countDocuments(),
                equipment.countDocuments(),
                bookings.countDocuments(),
                equipment.countDocuments({ status: 'pending' }),
                bookings.countDocuments({ bookingStatus: 'Completed' }),
            ]);

        res.send({
            totalUsers,
            totalEquipment,
            totalBookings,
            pendingApprovals,
            completedRentals,
            totalRevenue: await sumAmount(active),
            monthlyBookings: await monthlyStats(active),
        });
    })
);

// Owner dashboard numbers and chart data
app.get(
    '/analytics/owner',
    verifyToken,
    verifyRole('owner', 'admin'),
    handle(async (req, res) => {
        const mine = { ownerEmail: req.user.email, bookingStatus: { $ne: 'Cancelled' } };

        const [totalEquipment, completedRentals] = await Promise.all([
            equipment.countDocuments({ ownerEmail: req.user.email }),
            bookings.countDocuments({ ownerEmail: req.user.email, bookingStatus: 'Completed' }),
        ]);

        const monthly = await monthlyStats(mine);

        res.send({
            totalEquipment,
            completedRentals,
            totalEarnings: await sumAmount(mine),
            monthlyEarnings: monthly.map((m) => ({
                month: m.month,
                earnings: m.revenue,
                bookings: m.bookings,
            })),
        });
    })
);


// =====================================================
// 13. ERRORS & START
// =====================================================

// Unknown route -> 404
app.use((req, res) => {
    res.status(404).send({ message: 'Route not found' });
});

// Any error from a route ends up here
app.use((err, req, res, next) => {
    console.error('Server error:', err); // full error shows only in the server terminal
    res.status(err.status || 500).send({
        message: err.status && err.status < 500 ? err.message : 'Something went wrong on the server',
    });
});

// Start listening for requests
app.listen(port, () => {
    console.log(`GearLoop server running on port ${port}`);
});