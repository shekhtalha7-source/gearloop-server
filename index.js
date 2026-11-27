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


