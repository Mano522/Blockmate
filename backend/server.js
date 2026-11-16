import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { v2 as cloudinary } from 'cloudinary';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const port = Number(process.env.PORT || 8000);
const jwtSecret = process.env.JWT_SECRET || 'development-only-secret';
const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
const cloudinaryConfigured = Boolean(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET);

if (cloudinaryConfigured) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
    secure: true
  });
}

app.use(cors({ origin: frontendUrl.split(',').map((value) => value.trim()), credentials: true }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const uploadDirectory = path.join(__dirname, 'uploads');
fs.mkdirSync(uploadDirectory, { recursive: true });
app.use('/uploads', express.static(uploadDirectory));

const fileStorage = multer.diskStorage({
  destination: uploadDirectory,
  filename: (_request, file, callback) => {
    const extension = path.extname(file.originalname);
    callback(null, `${Date.now()}-${crypto.randomUUID()}${extension}`);
  }
});
const upload = multer({
  storage: cloudinaryConfigured ? multer.memoryStorage() : fileStorage,
  limits: { fileSize: 10 * 1024 * 1024 }
});

const userSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  dob: Date,
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  password: { type: String, required: true },
  role: { type: String, enum: ['user', 'admin'], default: 'user' },
  resetPasswordToken: String,
  resetPasswordExpires: Date
}, { timestamps: true });

const subjectSchema = new mongoose.Schema({
  title: { type: String, required: true, trim: true },
  semester: { type: String, required: true, trim: true },
  order: { type: Number, default: 0 }
}, { timestamps: true });

const moduleSchema = new mongoose.Schema({
  title: { type: String, required: true, trim: true },
  subject: { type: mongoose.Schema.Types.ObjectId, ref: 'Subject', required: true },
  order: { type: Number, default: 0 },
  files: [{ name: String, url: String, publicId: String, resourceType: String }]
}, { timestamps: true });

const categorySchema = new mongoose.Schema({
  title: { type: String, required: true, trim: true },
  desc: { type: String, default: '' },
  subjectId: mongoose.Schema.Types.ObjectId,
  moduleId: { type: mongoose.Schema.Types.ObjectId, ref: 'Module', required: true },
  files: [{ name: String, url: String, publicId: String, resourceType: String }]
}, { timestamps: true });

const User = mongoose.model('User', userSchema);
const Subject = mongoose.model('Subject', subjectSchema);
const Module = mongoose.model('Module', moduleSchema);
const Category = mongoose.model('Category', categorySchema);

const publicUser = (user) => ({
  _id: user._id,
  name: user.name,
  email: user.email,
  dob: user.dob,
  role: user.role
});

const createToken = (user) => jwt.sign({ id: user._id.toString(), role: user.role }, jwtSecret, { expiresIn: '7d' });
const authData = (user) => ({ token: createToken(user), user: publicUser(user), ...publicUser(user) });

const requireAuth = async (request, response, next) => {
  try {
    const token = request.headers.authorization?.replace(/^Bearer\s+/i, '');
    if (!token) return response.status(401).json({ message: 'Authentication required' });
    const payload = jwt.verify(token, jwtSecret);
    request.user = await User.findById(payload.id);
    if (!request.user) return response.status(401).json({ message: 'User not found' });
    next();
  } catch {
    response.status(401).json({ message: 'Invalid or expired token' });
  }
};

const asyncRoute = (handler) => (request, response, next) => Promise.resolve(handler(request, response, next)).catch(next);

app.get('/api/v1/health', (_request, response) => {
  const databaseConnected = mongoose.connection.readyState === 1;
  response.status(databaseConnected ? 200 : 503).json({
    ok: databaseConnected,
    service: 'blockmate-backend',
    database: databaseConnected ? 'connected' : 'disconnected'
  });
});

app.post('/api/v1/auth/signup', asyncRoute(async (request, response) => {
  const { name, dob, email, password } = request.body;
  if (!name || !email || !password) return response.status(400).json({ message: 'Name, email and password are required' });
  const normalizedEmail = email.trim().toLowerCase();
  if (await User.exists({ email: normalizedEmail })) return response.status(409).json({ message: 'Email is already registered' });
  const user = await User.create({ name: name.trim(), dob: dob || undefined, email: normalizedEmail, password: await bcrypt.hash(password, 12) });
  response.status(201).json({ ...authData(user), message: 'Account created successfully' });
}));

app.post('/api/v1/auth/login', asyncRoute(async (request, response) => {
  const email = request.body.email?.trim().toLowerCase();
  const user = await User.findOne({ email });
  if (!user || !(await bcrypt.compare(request.body.password || '', user.password))) return response.status(401).json({ message: 'Invalid email or password' });
  response.json(authData(user));
}));

app.get('/api/v1/auth/profile', requireAuth, (request, response) => response.json(publicUser(request.user)));

app.put('/api/v1/auth/profile', requireAuth, asyncRoute(async (request, response) => {
  const { name, dob, email } = request.body;
  if (email && email.toLowerCase() !== request.user.email) {
    const exists = await User.exists({ email: email.toLowerCase(), _id: { $ne: request.user._id } });
    if (exists) return response.status(409).json({ message: 'Email is already registered' });
  }
  Object.assign(request.user, { name, dob, email: email?.toLowerCase() });
  await request.user.save();
  response.json(publicUser(request.user));
}));

app.put('/api/v1/auth/change-password', requireAuth, asyncRoute(async (request, response) => {
  const { oldPassword, newPassword } = request.body;
  if (!(await bcrypt.compare(oldPassword || '', request.user.password))) return response.status(400).json({ message: 'Current password is incorrect' });
  request.user.password = await bcrypt.hash(newPassword, 12);
  await request.user.save();
  response.json({ message: 'Password updated successfully' });
}));

app.post('/api/v1/auth/forgot-password', asyncRoute(async (request, response) => {
  const user = await User.findOne({ email: request.body.email?.trim().toLowerCase() });
  if (user) {
    user.resetPasswordToken = crypto.randomBytes(32).toString('hex');
    user.resetPasswordExpires = Date.now() + 3600000;
    await user.save();
    console.warn(`Password reset token for ${user.email}: ${user.resetPasswordToken}`);
  }
  response.json({ message: 'If that email exists, reset instructions have been prepared.' });
}));

app.post('/api/v1/auth/reset-password', asyncRoute(async (request, response) => {
  const { token, password, newPassword } = request.body;
  const user = await User.findOne({ resetPasswordToken: token, resetPasswordExpires: { $gt: new Date() } });
  if (!user) return response.status(400).json({ message: 'Reset token is invalid or expired' });
  user.password = await bcrypt.hash(password || newPassword, 12);
  user.resetPasswordToken = undefined;
  user.resetPasswordExpires = undefined;
  await user.save();
  response.json({ message: 'Password reset successfully' });
}));

app.get('/api/v1/subjects', asyncRoute(async (request, response) => {
  const query = {};
  if (request.query.semester) query.semester = request.query.semester;
  if (request.query.title) query.title = request.query.title;
  response.json(await Subject.find(query).sort({ order: 1, title: 1 }));
}));
app.post('/api/v1/subjects', asyncRoute(async (request, response) => response.status(201).json(await Subject.create(request.body))));
app.delete('/api/v1/subjects/:id', asyncRoute(async (request, response) => {
  await Subject.findByIdAndDelete(request.params.id);
  await Module.deleteMany({ subject: request.params.id });
  await Category.deleteMany({ subjectId: request.params.id });
  response.json({ message: 'Subject deleted' });
}));

app.get('/api/v1/modules', asyncRoute(async (request, response) => {
  const query = request.query.subjectId ? { subject: request.query.subjectId } : {};
  response.json(await Module.find(query).sort({ order: 1, title: 1 }));
}));
app.post('/api/v1/modules', asyncRoute(async (request, response) => {
  const subject = request.body.subject || request.body.subjectId;
  response.status(201).json(await Module.create({ ...request.body, subject }));
}));
app.delete('/api/v1/modules/:id', asyncRoute(async (request, response) => {
  await Module.findByIdAndDelete(request.params.id);
  await Category.deleteMany({ moduleId: request.params.id });
  response.json({ message: 'Module deleted' });
}));

app.get('/api/v1/categories', asyncRoute(async (request, response) => {
  const query = {};
  if (request.query.moduleId) query.moduleId = request.query.moduleId;
  if (request.query.search) query.$or = [{ title: new RegExp(request.query.search, 'i') }, { desc: new RegExp(request.query.search, 'i') }];
  response.json(await Category.find(query).sort({ createdAt: -1 }));
}));
app.get('/api/v1/categories/:id', asyncRoute(async (request, response) => response.json(await Category.findById(request.params.id))));
app.post('/api/v1/categories', asyncRoute(async (request, response) => response.status(201).json(await Category.create(request.body))));
app.put('/api/v1/categories/:id', asyncRoute(async (request, response) => response.json(await Category.findByIdAndUpdate(request.params.id, request.body, { new: true, runValidators: true }))));
app.delete('/api/v1/categories/:id', asyncRoute(async (request, response) => {
  await Category.findByIdAndDelete(request.params.id);
  response.json({ message: 'Question deleted' });
}));

const findContent = async (type, id) => {
  const model = type === 'module' ? Module : Category;
  return model.findById(id);
};
app.post('/api/v1/upload/:type/:id', upload.single('file'), asyncRoute(async (request, response) => {
  const content = await findContent(request.params.type, request.params.id);
  if (!content || !request.file) return response.status(404).json({ message: 'Content or file not found' });
  const name = request.body.name || request.file.originalname;
  let uploadedFile;

  if (cloudinaryConfigured) {
    try {
      const result = await new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream({ folder: 'blockmate', resource_type: 'auto' }, (error, uploadResult) => {
          if (error) reject(error);
          else resolve(uploadResult);
        });
        stream.end(request.file.buffer);
      });
      uploadedFile = { name, url: result.secure_url, publicId: result.public_id, resourceType: result.resource_type };
    } catch (error) {
      console.error('Cloudinary upload failed; saving file locally:', error.message);
    }
  }

  if (!uploadedFile) {
    const filename = request.file.filename || `${Date.now()}-${crypto.randomUUID()}${path.extname(request.file.originalname)}`;
    if (request.file.buffer) fs.writeFileSync(path.join(uploadDirectory, filename), request.file.buffer);
    uploadedFile = { name, url: `/uploads/${filename}` };
  }

  content.files.push(uploadedFile);
  await content.save();
  response.status(201).json(content.files.at(-1));
}));
app.post('/api/v1/upload/link/:type/:id', asyncRoute(async (request, response) => {
  const content = await findContent(request.params.type, request.params.id);
  if (!content) return response.status(404).json({ message: 'Content not found' });
  content.files.push({ name: request.body.name, url: request.body.url });
  await content.save();
  response.status(201).json(content.files.at(-1));
}));
app.delete('/api/v1/upload/:type/:id/:fileId', asyncRoute(async (request, response) => {
  const content = await findContent(request.params.type, request.params.id);
  if (!content) return response.status(404).json({ message: 'Content not found' });
  const file = content.files.id(request.params.fileId);
  if (file?.publicId && cloudinaryConfigured) {
    await cloudinary.uploader.destroy(file.publicId, { resource_type: file.resourceType || 'image' });
  } else if (file?.url.startsWith('/uploads/')) {
    fs.rm(path.join(__dirname, file.url), { force: true }, () => {});
  }
  content.files.pull(request.params.fileId);
  await content.save();
  response.json({ message: 'File deleted' });
}));

app.use((_request, response) => response.status(404).json({ message: 'Route not found' }));
app.use((error, _request, response, _next) => {
  console.error(error);
  response.status(error.name === 'ValidationError' ? 400 : 500).json({ message: error.message || 'Internal server error' });
});

const startServer = async () => {
  try {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/blockmate', {
      serverSelectionTimeoutMS: 5000
    });
    console.log('Connected to MongoDB');
    app.listen(port, () => console.log(`BlockMate backend listening on http://localhost:${port}`));
  } catch (error) {
    console.error('MongoDB connection failed:', error.message);
    process.exitCode = 1;
  }
};

startServer();
