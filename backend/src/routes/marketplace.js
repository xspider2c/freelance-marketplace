'use strict';
const express = require('express');
const pool = require('../db');
const router = express.Router();
const wrap = fn => (req,res,next) => Promise.resolve(fn(req,res,next)).catch(next);
const auth = (req,res,next) => { if (!req.session?.userId) return res.status(401).json({error:'ابتدا وارد حساب کاربری شوید.'}); next(); };
const idOk = v => /^\d+$/.test(String(v || ''));
const clean = v => typeof v === 'string' ? v.trim() : '';
const notify = async (client,userId,projectId,type,content) => client.query(
  'INSERT INTO notifications(user_id,project_id,type,content) VALUES($1,$2,$3,$4)',[userId,projectId,type,content]
);
async function participants(client, projectId) {
  const {rows} = await client.query(`SELECT p.id,p.employer_id,pr.freelancer_id,p.status,p.title,
    pr.amount,pr.estimated_days,pr.estimated_hours,p.pricing_type
    FROM projects p LEFT JOIN proposals pr ON pr.project_id=p.id AND pr.status='accepted' WHERE p.id=$1`,[projectId]);
  return rows[0];
}
function requireParticipant(req,res,next) {
  (async()=>{
    if (!idOk(req.params.id)) return res.status(400).json({error:'شناسه پروژه نامعتبر است.'});
    const p = await participants(pool,req.params.id);
    if (!p) return res.status(404).json({error:'پروژه پیدا نشد.'});
    if (String(p.employer_id)!==String(req.session.userId) && String(p.freelancer_id)!==String(req.session.userId))
      return res.status(403).json({error:'شما به این پروژه دسترسی ندارید.'});
    req.project = p; next();
  })().catch(next);
}

// Marketplace project list, optional live search and status filter.
router.get('/projects', wrap(async(req,res)=>{
  const q = clean(req.query.q).slice(0,100), status = clean(req.query.status);
  const params=[]; let where="p.status='open'";
  if(q){params.push(`%${q}%`);where+=` AND (p.title ILIKE $${params.length} OR p.description ILIKE $${params.length})`;}
  if(status && ['draft','open','in_progress','submitted','revision_requested','completed','cancelled'].includes(status)){
    params.push(status);where+=` AND p.status=$${params.length}`;
  }
  const {rows}=await pool.query(`SELECT p.id,p.title,p.description,p.pricing_type,p.budget,p.deadline,p.status,p.created_at,
    u.id employer_id,u.first_name employer_first_name,u.last_name employer_last_name,
    (SELECT count(*) FROM proposals x WHERE x.project_id=p.id) proposal_count
    FROM projects p JOIN users u ON u.id=p.employer_id WHERE ${where} ORDER BY p.created_at DESC LIMIT 100`,params);
  res.json({projects:rows});
}));

router.post('/projects',auth,wrap(async(req,res)=>{
  const b=req.body||{}, title=clean(b.title), description=clean(b.description), pricing=b.pricingType;
  const budget=Number(b.budget);
  if(title.length<3||title.length>200||description.length<10||!['fixed_price','hourly'].includes(pricing)||!Number.isFinite(budget)||budget<=0)
    return res.status(400).json({error:'عنوان، توضیحات، نوع قیمت‌گذاری یا بودجه معتبر نیست.'});
  const status=b.publish===false?'draft':'open';
  const {rows}=await pool.query(`INSERT INTO projects(employer_id,title,description,pricing_type,budget,deadline,status)
    VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,[req.session.userId,title,description,pricing,budget,b.deadline||null,status]);
  res.status(201).json({project:rows[0]});
}));
router.get('/projects/mine',auth,wrap(async(req,res)=>{
  const {rows}=await pool.query(`SELECT p.*,(SELECT count(*) FROM proposals pr WHERE pr.project_id=p.id) proposal_count
    FROM projects p WHERE p.employer_id=$1 ORDER BY p.created_at DESC`,[req.session.userId]);
  res.json({projects:rows});
}));
router.get('/projects/:id',wrap(async(req,res)=>{
  if(!idOk(req.params.id)) return res.status(400).json({error:'شناسه نامعتبر است.'});
  const {rows}=await pool.query(`SELECT p.*,u.first_name employer_first_name,u.last_name employer_last_name,
    (SELECT count(*) FROM proposals pr WHERE pr.project_id=p.id) proposal_count
    FROM projects p JOIN users u ON u.id=p.employer_id WHERE p.id=$1`,[req.params.id]);
  if(!rows[0]) return res.status(404).json({error:'پروژه پیدا نشد.'});
  res.json({project:rows[0]});
}));
router.patch('/projects/:id',auth,wrap(async(req,res)=>{
  const {rows}=await pool.query('SELECT * FROM projects WHERE id=$1 AND employer_id=$2',[req.params.id,req.session.userId]);
  const p=rows[0]; if(!p) return res.status(404).json({error:'پروژه پیدا نشد یا متعلق به شما نیست.'});
  if(!['draft','open'].includes(p.status)) return res.status(409).json({error:'این پروژه در وضعیت فعلی قابل ویرایش نیست.'});
  const b=req.body||{}; const title=clean(b.title??p.title), description=clean(b.description??p.description);
  const budget=Number(b.budget??p.budget);
  const {rows:updated}=await pool.query(`UPDATE projects SET title=$1,description=$2,budget=$3,deadline=$4 WHERE id=$5 RETURNING *`,[title,description,budget,b.deadline??p.deadline, p.id]);
  res.json({project:updated[0]});
}));
router.post('/projects/:id/cancel',auth,wrap(async(req,res)=>{
  const {rows}=await pool.query(`UPDATE projects SET status='cancelled' WHERE id=$1 AND employer_id=$2 AND status IN ('draft','open','in_progress') RETURNING *`,[req.params.id,req.session.userId]);
  if(!rows[0]) return res.status(409).json({error:'پروژه پیدا نشد یا در وضعیت فعلی قابل لغو نیست.'});
  res.json({project:rows[0]});
}));

// Proposals
router.post('/projects/:id/proposals',auth,wrap(async(req,res)=>{
  const b=req.body||{}, amount=Number(b.amount), cover=clean(b.coverLetter);
  if(!Number.isFinite(amount)||amount<=0||cover.length<10) return res.status(400).json({error:'مبلغ و متن پیشنهاد معتبر نیست.'});
  const p=(await pool.query('SELECT * FROM projects WHERE id=$1',[req.params.id])).rows[0];
  if(!p||p.status!=='open') return res.status(409).json({error:'این پروژه برای دریافت پیشنهاد باز نیست.'});
  if(String(p.employer_id)===String(req.session.userId)) return res.status(403).json({error:'نمی‌توانید برای پروژه خودتان پیشنهاد ارسال کنید.'});
  try {
    const {rows}=await pool.query(`INSERT INTO proposals(project_id,freelancer_id,amount,cover_letter,estimated_days,estimated_hours)
      VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,[p.id,req.session.userId,amount,cover, b.estimatedDays||null,b.estimatedHours||null]);
    await pool.query('INSERT INTO notifications(user_id,project_id,type,content) VALUES($1,$2,$3,$4)',[p.employer_id,p.id,'proposal','پیشنهاد جدیدی برای پروژه شما ثبت شد.']);
    res.status(201).json({proposal:rows[0]});
  } catch(e){if(e.code==='23505') return res.status(409).json({error:'قبلاً برای این پروژه پیشنهاد داده‌اید.'}); throw e;}
}));
router.get('/projects/:id/proposals',auth,wrap(async(req,res)=>{
  const p=(await pool.query('SELECT employer_id FROM projects WHERE id=$1',[req.params.id])).rows[0];
  if(!p) return res.status(404).json({error:'پروژه پیدا نشد.'});
  if(String(p.employer_id)!==String(req.session.userId)) return res.status(403).json({error:'فقط کارفرما می‌تواند پیشنهادها را مشاهده کند.'});
  const {rows}=await pool.query(`SELECT pr.*,u.first_name,u.last_name,u.email FROM proposals pr JOIN users u ON u.id=pr.freelancer_id WHERE pr.project_id=$1 ORDER BY pr.created_at`,[req.params.id]);
  res.json({proposals:rows});
}));
router.get('/proposals/mine',auth,wrap(async(req,res)=>{
  const {rows}=await pool.query(`SELECT pr.*,p.title project_title,p.status project_status,p.employer_id FROM proposals pr JOIN projects p ON p.id=pr.project_id WHERE pr.freelancer_id=$1 ORDER BY pr.created_at DESC`,[req.session.userId]);
  res.json({proposals:rows});
}));
router.post('/proposals/:id/accept',auth,wrap(async(req,res)=>{
  const client=await pool.connect();
  try {await client.query('BEGIN');
    const pr=(await client.query(`SELECT pr.*,p.employer_id,p.status project_status,p.title FROM proposals pr JOIN projects p ON p.id=pr.project_id WHERE pr.id=$1 FOR UPDATE OF p,pr`,[req.params.id])).rows[0];
    if(!pr){await client.query('ROLLBACK');return res.status(404).json({error:'پیشنهاد پیدا نشد.'});}
    if(String(pr.employer_id)!==String(req.session.userId)){await client.query('ROLLBACK');return res.status(403).json({error:'فقط کارفرما می‌تواند پیشنهاد را بپذیرد.'});}
    if(pr.project_status!=='open'||pr.status!=='pending'){await client.query('ROLLBACK');return res.status(409).json({error:'این پیشنهاد دیگر قابل پذیرش نیست.'});}
    await client.query("UPDATE proposals SET status='accepted' WHERE id=$1",[pr.id]);
    await notify(client,pr.freelancer_id,pr.project_id,'proposal_accepted','پیشنهاد شما پذیرفته شد. فضای کاری پروژه فعال است.');
    await client.query('COMMIT');res.json({message:'پیشنهاد پذیرفته شد.'});
  }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
}));
router.post('/proposals/:id/reject',auth,wrap(async(req,res)=>{
  const {rows}=await pool.query(`UPDATE proposals pr SET status='rejected' FROM projects p WHERE pr.project_id=p.id AND pr.id=$1 AND p.employer_id=$2 AND p.status='open' AND pr.status='pending' RETURNING pr.*`,[req.params.id,req.session.userId]);
  if(!rows[0]) return res.status(409).json({error:'پیشنهاد پیدا نشد یا قابل رد نیست.'});
  res.json({proposal:rows[0]});
}));

// Workspace
router.get('/projects/:id/workspace',auth,requireParticipant,wrap(async(req,res)=>{
  const p=req.project;
  const {rows:users}=await pool.query(`SELECT id,first_name,last_name,email FROM users WHERE id=ANY($1::bigint[])`,[[p.employer_id,p.freelancer_id]]);
  const {rows:submissions}=await pool.query('SELECT * FROM project_submissions WHERE project_id=$1 ORDER BY version DESC',[p.id]);
  res.json({project:p,employer:users.find(u=>String(u.id)===String(p.employer_id)),freelancer:users.find(u=>String(u.id)===String(p.freelancer_id)),submissions});
}));

// Messages
router.get('/projects/:id/messages',auth,requireParticipant,wrap(async(req,res)=>{
  const {rows}=await pool.query(`SELECT m.*,u.first_name,u.last_name FROM project_messages m JOIN users u ON u.id=m.sender_id WHERE m.project_id=$1 ORDER BY m.created_at ASC LIMIT 500`,[req.project.id]);
  await pool.query('UPDATE project_messages SET read_at=now() WHERE project_id=$1 AND recipient_id=$2 AND read_at IS NULL',[req.project.id,req.session.userId]);
  res.json({messages:rows});
}));
router.post('/projects/:id/messages',auth,requireParticipant,wrap(async(req,res)=>{
  const content=clean(req.body?.content); if(!content||content.length>5000) return res.status(400).json({error:'متن پیام باید بین ۱ تا ۵۰۰۰ کاراکتر باشد.'});
  const recipient=String(req.session.userId)===String(req.project.employer_id)?req.project.freelancer_id:req.project.employer_id;
  const {rows}=await pool.query('INSERT INTO project_messages(project_id,sender_id,recipient_id,content) VALUES($1,$2,$3,$4) RETURNING *',[req.project.id,req.session.userId,recipient,content]);
  await pool.query('INSERT INTO notifications(user_id,project_id,type,content) VALUES($1,$2,$3,$4)',[recipient,req.project.id,'message','پیام جدیدی در فضای کاری پروژه دریافت کردید.']);
  res.status(201).json({message:rows[0]});
}));
router.get('/projects/:id/messages/unread-count',auth,requireParticipant,wrap(async(req,res)=>{
  const {rows}=await pool.query('SELECT count(*)::int count FROM project_messages WHERE project_id=$1 AND recipient_id=$2 AND read_at IS NULL',[req.project.id,req.session.userId]);res.json({count:rows[0].count});
}));

// Submissions and revisions
router.post('/projects/:id/submissions',auth,requireParticipant,wrap(async(req,res)=>{
  if(String(req.session.userId)!==String(req.project.freelancer_id)) return res.status(403).json({error:'فقط فریلنسر منتخب می‌تواند کار را تحویل دهد.'});
  if(!['in_progress','revision_requested'].includes(req.project.status)) return res.status(409).json({error:'در وضعیت فعلی امکان تحویل وجود ندارد.'});
  const title=clean(req.body?.title), description=clean(req.body?.description), url=clean(req.body?.deliverableUrl);
  if(title.length<2||!description||description.length>5000||(!url&&description.length<10)) return res.status(400).json({error:'اطلاعات تحویل معتبر نیست.'});
  const client=await pool.connect();
  try {await client.query('BEGIN');
    const {rows:v}=await client.query('SELECT COALESCE(MAX(version),0)+1 version FROM project_submissions WHERE project_id=$1',[req.project.id]);
    await client.query("UPDATE project_submissions SET status='superseded' WHERE project_id=$1 AND status='revision_requested'",[req.project.id]);
    const {rows}=await client.query(`INSERT INTO project_submissions(project_id,freelancer_id,version,title,description,deliverable_url)
      VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,[req.project.id,req.session.userId,v[0].version,title,description,url||null]);
    await client.query("UPDATE projects SET status='submitted' WHERE id=$1",[req.project.id]);
    await notify(client,req.project.employer_id,req.project.id,'submission','فریلنسر نتیجه کار را تحویل داده است.');
    await client.query('COMMIT');res.status(201).json({submission:rows[0]});
  }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
}));
router.get('/projects/:id/submissions',auth,requireParticipant,wrap(async(req,res)=>{
  const {rows}=await pool.query(`SELECT s.*,u.first_name,u.last_name FROM project_submissions s JOIN users u ON u.id=s.freelancer_id WHERE s.project_id=$1 ORDER BY s.version DESC`,[req.project.id]);
  res.json({submissions:rows});
}));
router.post('/submissions/:id/request-revision',auth,wrap(async(req,res)=>{
  const reason=clean(req.body?.description); if(reason.length<3||reason.length>5000) return res.status(400).json({error:'توضیحات اصلاح الزامی است.'});
  const client=await pool.connect();
  try {await client.query('BEGIN');
    const s=(await client.query(`SELECT s.*,p.employer_id,p.status project_status FROM project_submissions s JOIN projects p ON p.id=s.project_id WHERE s.id=$1 FOR UPDATE OF s,p`,[req.params.id])).rows[0];
    if(!s){await client.query('ROLLBACK');return res.status(404).json({error:'تحویل پیدا نشد.'});}
    if(String(s.employer_id)!==String(req.session.userId)){await client.query('ROLLBACK');return res.status(403).json({error:'فقط کارفرما می‌تواند درخواست اصلاح ثبت کند.'});}
    if(s.project_status!=='submitted'||s.status!=='pending'){await client.query('ROLLBACK');return res.status(409).json({error:'این تحویل قابل اصلاح نیست.'});}
    await client.query("UPDATE project_submissions SET status='revision_requested',reviewed_at=now() WHERE id=$1",[s.id]);
    await client.query('INSERT INTO submission_revisions(submission_id,employer_id,description) VALUES($1,$2,$3)',[s.id,req.session.userId,reason]);
    await client.query("UPDATE projects SET status='revision_requested' WHERE id=$1",[s.project_id]);
    await notify(client,s.freelancer_id,s.project_id,'revision','کارفرما درخواست اصلاح ثبت کرده است.');
    await client.query('COMMIT');res.json({message:'درخواست اصلاح ثبت شد.'});
  }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
}));
router.post('/submissions/:id/approve',auth,wrap(async(req,res)=>{
  const client=await pool.connect();
  try {await client.query('BEGIN');
    const s=(await client.query(`SELECT s.*,p.employer_id,p.status project_status FROM project_submissions s JOIN projects p ON p.id=s.project_id WHERE s.id=$1 FOR UPDATE OF s,p`,[req.params.id])).rows[0];
    if(!s){await client.query('ROLLBACK');return res.status(404).json({error:'تحویل پیدا نشد.'});}
    if(String(s.employer_id)!==String(req.session.userId)){await client.query('ROLLBACK');return res.status(403).json({error:'فقط کارفرما می‌تواند تحویل را تأیید کند.'});}
    if(s.project_status!=='submitted'||s.status!=='pending'){await client.query('ROLLBACK');return res.status(409).json({error:'این تحویل قابل تأیید نیست.'});}
    await client.query("UPDATE project_submissions SET status='approved',reviewed_at=now() WHERE id=$1",[s.id]);
    await client.query("UPDATE projects SET status='completed' WHERE id=$1",[s.project_id]);
    await notify(client,s.freelancer_id,s.project_id,'completed','پروژه توسط کارفرما تکمیل و تأیید شد.');
    await client.query('COMMIT');res.json({message:'پروژه با موفقیت تکمیل شد.'});
  }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
}));
router.get('/submissions/:id/revisions',auth,wrap(async(req,res)=>{
  const {rows}=await pool.query(`SELECT r.*,p.employer_id,pr.freelancer_id FROM submission_revisions r JOIN project_submissions s ON s.id=r.submission_id JOIN projects p ON p.id=s.project_id JOIN proposals pr ON pr.project_id=p.id AND pr.status='accepted' WHERE r.submission_id=$1`,[req.params.id]);
  if(!rows.length) return res.json({revisions:[]});
  if(![String(rows[0].employer_id),String(rows[0].freelancer_id)].includes(String(req.session.userId))) return res.status(403).json({error:'دسترسی غیرمجاز.'});
  res.json({revisions:rows.map(({employer_id,freelancer_id,...r})=>r)});
}));

// Reviews
router.post('/projects/:id/reviews',auth,requireParticipant,wrap(async(req,res)=>{
  if(req.project.status!=='completed') return res.status(409).json({error:'فقط پس از تکمیل پروژه می‌توانید نظر ثبت کنید.'});
  const rating=Number(req.body?.rating), comment=clean(req.body?.comment);
  if(!Number.isInteger(rating)||rating<1||rating>5||comment.length<1||comment.length>3000) return res.status(400).json({error:'امتیاز باید بین ۱ تا ۵ و متن نظر الزامی است.'});
  const reviewee=String(req.session.userId)===String(req.project.employer_id)?req.project.freelancer_id:req.project.employer_id;
  try {const {rows}=await pool.query('INSERT INTO project_reviews(project_id,reviewer_id,reviewee_id,rating,comment) VALUES($1,$2,$3,$4,$5) RETURNING *',[req.project.id,req.session.userId,reviewee,rating,comment]);res.status(201).json({review:rows[0]});}
  catch(e){if(e.code==='23505')return res.status(409).json({error:'شما قبلاً برای این پروژه نظر ثبت کرده‌اید.'});throw e;}
}));
router.get('/users/:id/reviews',wrap(async(req,res)=>{
  const {rows}=await pool.query(`SELECT r.*,u.first_name,u.last_name,p.title project_title FROM project_reviews r JOIN users u ON u.id=r.reviewer_id JOIN projects p ON p.id=r.project_id WHERE r.reviewee_id=$1 ORDER BY r.created_at DESC`,[req.params.id]);
  const avg=await pool.query('SELECT COALESCE(AVG(rating),0)::numeric(3,2) average,count(*)::int count FROM project_reviews WHERE reviewee_id=$1',[req.params.id]);
  res.json({reviews:rows,rating:avg.rows[0]});
}));

// Notifications
router.get('/notifications',auth,wrap(async(req,res)=>{const {rows}=await pool.query('SELECT * FROM notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100',[req.session.userId]);res.json({notifications:rows});}));
router.get('/notifications/unread-count',auth,wrap(async(req,res)=>{const {rows}=await pool.query('SELECT count(*)::int count FROM notifications WHERE user_id=$1 AND is_read=false',[req.session.userId]);res.json({count:rows[0].count});}));
router.patch('/notifications/:id/read',auth,wrap(async(req,res)=>{const {rows}=await pool.query('UPDATE notifications SET is_read=true WHERE id=$1 AND user_id=$2 RETURNING *',[req.params.id,req.session.userId]);if(!rows[0])return res.status(404).json({error:'اعلان پیدا نشد.'});res.json({notification:rows[0]});}));

module.exports=router;
