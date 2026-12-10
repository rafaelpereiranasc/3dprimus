'use strict';

const express = require('express');
const { Pool } = require('pg');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_SECRET = 'odeioender3';

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(__dirname));

const SUPABASE_CONNECTION_STRING =
    process.env.DATABASE_URL ||
    "postgresql://postgres.arzeuhkhqmuruozgpzjp:Abde08092016%25%23@aws-2-us-east-1.pooler.supabase.com:5432/postgres";

const pool = new Pool({
    connectionString: SUPABASE_CONNECTION_STRING,
    ssl: { rejectUnauthorized: false }
});

// --- TRAVA ANTI-DUPLICAÇÃO NO SERVIDOR (BLOQUEIA POST IDÊNTICO EM MENOS DE 5 SEGUNDOS) ---
const recentPostRequests = new Map();

app.use((req, res, next) => {
    if (req.method !== 'POST') return next();

    const fingerprint = `${req.path}:${JSON.stringify(req.body)}`;
    const now = Date.now();
    const lastTime = recentPostRequests.get(fingerprint);

    if (lastTime && (now - lastTime) < 5000) {
        console.warn(`Requisição duplicada bloqueada em ${req.path}`);
        return res.status(200).json({ success: true, duplicatedIgnored: true });
    }

    recentPostRequests.set(fingerprint, now);

    for (const [key, timestamp] of recentPostRequests.entries()) {
        if (now - timestamp > 10000) recentPostRequests.delete(key);
    }

    next();
});

function parseJsonArraySafe(val) {
    if (!val) return [];
    if (Array.isArray(val)) return val;
    try {
        const parsed = JSON.parse(val);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function isAdminRequest(req) {
    return req.headers['x-admin-key'] === ADMIN_SECRET;
}

async function initDB() {
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS os_v2 (
                id SERIAL PRIMARY KEY,
                os_number TEXT, client TEXT, phone TEXT, item TEXT, reported_defect TEXT,
                date TEXT, deadline TEXT, status TEXT, labor_cost REAL, parts_cost REAL,
                total REAL, paid REAL, executed_service TEXT, warranty_term TEXT, checklist_json TEXT
            );

            CREATE TABLE IF NOT EXISTS pedidos_v2 (
                id SERIAL PRIMARY KEY,
                os_number TEXT,
                client TEXT, phone TEXT, product TEXT, start_date TEXT, deadline TEXT,
                status TEXT, financial_status TEXT, responsible TEXT, total REAL,
                cost REAL, paid REAL, payment_method TEXT, notes TEXT,
                commission_paid BOOLEAN DEFAULT FALSE,
                commission_paid_date TEXT
            );

            CREATE TABLE IF NOT EXISTS expenses_v2 (
                id SERIAL PRIMARY KEY,
                description TEXT NOT NULL,
                category TEXT,
                date TEXT,
                amount REAL,
                payment_method TEXT
            );

            CREATE TABLE IF NOT EXISTS makers_v2 (
                id SERIAL PRIMARY KEY,
                name TEXT UNIQUE NOT NULL
            );

            CREATE TABLE IF NOT EXISTS printers_v4 (
                id SERIAL PRIMARY KEY,
                model TEXT,
                serial TEXT,
                supplier TEXT,
                client TEXT,
                contact TEXT,
                valor NUMERIC,
                date TEXT,
                initial_hours REAL,
                notes TEXT,
                history_json TEXT
            );

            CREATE TABLE IF NOT EXISTS primus_data (
                id SMALLINT PRIMARY KEY CHECK (id = 1),
                dados JSONB NOT NULL,
                atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS public.caixa_entradas (
                id SERIAL PRIMARY KEY,
                data_lancamento TEXT NOT NULL,
                hora_lancamento TEXT NOT NULL,
                pedido_id TEXT DEFAULT '',
                pedido_os TEXT DEFAULT '',
                tipo_lancamento TEXT DEFAULT 'Venda Avulsa / Produção',
                descricao TEXT NOT NULL,
                categoria TEXT DEFAULT 'Venda / Serviço',
                forma_pagamento TEXT DEFAULT 'Pix',
                valor NUMERIC(10,2) NOT NULL DEFAULT 0,
                observacao TEXT DEFAULT '',
                criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `);

        await pool.query(`ALTER TABLE printers_v4 ADD COLUMN IF NOT EXISTS contact TEXT;`);
        await pool.query(`ALTER TABLE printers_v4 ADD COLUMN IF NOT EXISTS valor NUMERIC;`);
        await pool.query(`ALTER TABLE pedidos_v2 ADD COLUMN IF NOT EXISTS os_number TEXT;`);
        await pool.query(`ALTER TABLE pedidos_v2 ADD COLUMN IF NOT EXISTS commission_paid BOOLEAN DEFAULT FALSE;`);
        await pool.query(`ALTER TABLE pedidos_v2 ADD COLUMN IF NOT EXISTS commission_paid_date TEXT;`);
        await pool.query(`ALTER TABLE public.caixa_entradas ADD COLUMN IF NOT EXISTS pedido_id TEXT DEFAULT '';`);
        await pool.query(`ALTER TABLE public.caixa_entradas ADD COLUMN IF NOT EXISTS pedido_os TEXT DEFAULT '';`);
        await pool.query(`ALTER TABLE public.caixa_entradas ADD COLUMN IF NOT EXISTS tipo_lancamento TEXT DEFAULT 'Venda Avulsa / Produção';`);

        const makersCount = await pool.query(`SELECT COUNT(*) FROM makers_v2`);
        if (parseInt(makersCount.rows[0].count, 10) === 0) {
            await pool.query(`INSERT INTO makers_v2 (name) VALUES ('Rafael'), ('Daniel') ON CONFLICT DO NOTHING`);
        }

        const missingSeqRes = await pool.query(`SELECT COUNT(*) FROM pedidos_v2 WHERE os_number IS NULL OR os_number = ''`);
        if (parseInt(missingSeqRes.rows[0].count, 10) > 0) {
            const allOrdersRes = await pool.query(`SELECT id, os_number FROM pedidos_v2 ORDER BY start_date ASC, id ASC`);
            let maxSeq = 0;
            allOrdersRes.rows.forEach(r => {
                const n = parseInt(String(r.os_number || '').replace(/\D/g, ''), 10);
                if (!isNaN(n) && n > maxSeq && n < 5000) maxSeq = n;
            });
            for (const row of allOrdersRes.rows) {
                if (!row.os_number || row.os_number.trim() === '') {
                    maxSeq++;
                    const formatted = String(maxSeq).padStart(4, '0');
                    await pool.query(`UPDATE pedidos_v2 SET os_number = $1 WHERE id = $2`, [formatted, row.id]);
                }
            }
        }

        console.log("Banco PostgreSQL (Supabase) conectado e tabelas prontas!");
    } catch (err) {
        console.error("Erro ao inicializar o banco:", err);
    }
}
initDB();

// --- ROTA DE IMPORTAÇÃO AUTOMÁTICA DAS IMPRESSORAS ---
app.get('/api/import-printers-now', async (req, res) => {
    try {
        if (!fs.existsSync('printers_import.json')) {
            return res.send('Erro: Arquivo printers_import.json não encontrado na raiz do projeto!');
        }
        const rawdata = fs.readFileSync('printers_import.json', 'utf8');
        const printers = JSON.parse(rawdata);

        let count = 0;
        for (let p of printers) {
            await pool.query(
                `INSERT INTO printers_v4 (model, serial, supplier, client, contact, valor, date, initial_hours, notes, history_json) 
                 VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, '[]')`,
                [p.model, p.serial || '', p.supplier || '', p.client, p.contact || '', p.valor || 0, p.date, p.notes]
            );
            count++;
        }
        res.send(`Sucesso! ${count} impressoras foram importadas para o PostgreSQL da 3D Primus!`);
    } catch (err) {
        console.error(err);
        res.status(500).send('Erro na importação: ' + err.message);
    }
});

// --- ROTA DE BACKUP COMPLETO DO BANCO ---
app.get('/api/backup', async (req, res) => {
    try {
        const [printersRes, osRes, pedidosRes, expensesRes, makersRes, caixaRes] = await Promise.all([
            pool.query('SELECT * FROM printers_v4 ORDER BY id ASC'),
            pool.query('SELECT * FROM os_v2 ORDER BY id ASC'),
            pool.query('SELECT * FROM pedidos_v2 ORDER BY id ASC'),
            pool.query('SELECT * FROM expenses_v2 ORDER BY id ASC'),
            pool.query('SELECT * FROM makers_v2 ORDER BY id ASC'),
            pool.query('SELECT * FROM public.caixa_entradas ORDER BY id ASC')
        ]);

        const backupData = {
            exportedAt: new Date().toISOString(),
            system: '3D Primus',
            counts: {
                printers: printersRes.rows.length,
                os: osRes.rows.length,
                pedidos: pedidosRes.rows.length,
                expenses: expensesRes.rows.length,
                makers: makersRes.rows.length,
                caixa_entradas: caixaRes.rows.length
            },
            printers_v4: printersRes.rows,
            os_v2: osRes.rows,
            pedidos_v2: pedidosRes.rows,
            expenses_v2: expensesRes.rows,
            makers_v2: makersRes.rows,
            caixa_entradas: caixaRes.rows
        };

        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Content-Disposition', 'attachment; filename="backup-3dprimus.json"');
        res.send(JSON.stringify(backupData, null, 2));
    } catch (err) {
        console.error('Erro ao gerar backup:', err);
        res.status(500).json({ error: 'Erro ao gerar backup do banco de dados.' });
    }
});

// --- ROTAS DE FRENTE DE CAIXA (ENTRADAS DO DIA) ---
app.get('/api/caixa', async (req, res) => {
    try {
        const dataFiltro = req.query.data || new Date().toISOString().split('T')[0];
        const result = await pool.query(
            `SELECT * FROM public.caixa_entradas WHERE data_lancamento = $1 ORDER BY id DESC`,
            [dataFiltro]
        );

        const entradas = result.rows.map(row => ({
            id: row.id.toString(),
            dataLancamento: row.data_lancamento,
            horaLancamento: row.hora_lancamento,
            pedidoId: row.pedido_id || '',
            pedidoOs: row.pedido_os || '',
            tipoLancamento: row.tipo_lancamento || 'Venda Avulsa / Produção',
            descricao: row.descricao,
            categoria: row.categoria,
            formaPagamento: row.forma_pagamento,
            valor: Number(row.valor) || 0,
            observacao: row.observacao || ''
        }));

        const totalDia = entradas.reduce((acc, item) => acc + item.valor, 0);

        const porFormaPagamento = entradas.reduce((acc, item) => {
            const chave = item.formaPagamento || 'Outros';
            acc[chave] = (acc[chave] || 0) + item.valor;
            return acc;
        }, {});

        const porTipo = entradas.reduce((acc, item) => {
            const chave = item.tipoLancamento || 'Venda Avulsa / Produção';
            acc[chave] = (acc[chave] || 0) + item.valor;
            return acc;
        }, {});

        res.json({
            data: dataFiltro,
            totalDia,
            quantidade: entradas.length,
            porFormaPagamento,
            porTipo,
            entradas
        });
    } catch (err) {
        console.error('Erro ao buscar entradas do caixa:', err);
        res.status(500).json({ error: 'Erro ao buscar entradas do caixa' });
    }
});

app.post('/api/caixa', async (req, res) => {
    const data = req.body || {};
    try {
        const agora = new Date();
        const dataLancamento = String(data.dataLancamento || agora.toISOString().split('T')[0]);
        const horaLancamento = String(
            data.horaLancamento || agora.toTimeString().split(' ')[0].slice(0, 5)
        );
        const pedidoId = String(data.pedidoId || '');
        const pedidoOs = String(data.pedidoOs || '').trim();
        const tipoLancamento = String(data.tipoLancamento || 'Venda Avulsa / Produção').trim();
        const descricao = String(data.descricao || '').trim();
        const categoria = String(data.categoria || 'Impressão 3D / Pedido');
        const formaPagamento = String(data.formaPagamento || 'Pix');
        const valor = parseFloat(data.valor);
        const observacao = String(data.observacao || '');

        if (!descricao || isNaN(valor) || valor <= 0) {
            return res.status(400).json({
                success: false,
                error: 'Informe uma descrição e um valor maior que zero.'
            });
        }

        const result = await pool.query(
            `INSERT INTO public.caixa_entradas
             (data_lancamento, hora_lancamento, pedido_id, pedido_os, tipo_lancamento, descricao, categoria, forma_pagamento, valor, observacao)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             RETURNING id`,
            [
                dataLancamento,
                horaLancamento,
                pedidoId,
                pedidoOs,
                tipoLancamento,
                descricao,
                categoria,
                formaPagamento,
                valor,
                observacao
            ]
        );

        res.json({ success: true, id: result.rows[0].id.toString() });
    } catch (err) {
        console.error('Erro ao registrar entrada no caixa:', err);
        res.status(500).json({ success: false, error: 'Erro ao registrar entrada no caixa' });
    }
});

app.delete('/api/caixa/:id', async (req, res) => {
    try {
        await pool.query('DELETE FROM public.caixa_entradas WHERE id = $1', [parseInt(req.params.id, 10)]);
        res.json({ success: true });
    } catch (err) {
        console.error('Erro ao excluir entrada do caixa:', err);
        res.status(500).json({ success: false, error: 'Erro ao excluir entrada do caixa' });
    }
});

// --- ROTAS DE MAKERS (makers_v2) ---
app.get('/api/makers', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM makers_v2 ORDER BY id ASC');
        res.json(result.rows.map(r => ({
            id: r.id.toString(),
            name: r.name
        })));
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Erro ao buscar makers' });
    }
});

app.post('/api/makers', async (req, res) => {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ success: false, error: 'Nome obrigatório' });
    try {
        const result = await pool.query(
            `INSERT INTO makers_v2 (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id, name`,
            [name]
        );
        res.json({ success: true, id: result.rows[0].id.toString(), name: result.rows[0].name });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, error: 'Erro ao cadastrar maker' });
    }
});

app.delete('/api/makers/:id', async (req, res) => {
    try {
        await pool.query('DELETE FROM makers_v2 WHERE id = $1', [parseInt(req.params.id, 10)]);
        res.json({ success: true });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, error: 'Erro ao excluir maker' });
    }
});

// --- ROTAS DE ORDENS DE SERVIÇO (OS) ---
app.get('/api/os', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM os_v2 ORDER BY id DESC');
        res.json(result.rows.map(row => ({
            id: row.id.toString(),
            osNumber: row.os_number || '',
            client: row.client || '',
            phone: row.phone || '',
            item: row.item || '',
            reportedDefect: row.reported_defect || '',
            date: row.date || '',
            deadline: row.deadline || '',
            status: row.status || 'Em Andamento',
            laborCost: row.labor_cost || 0,
            partsCost: row.parts_cost || 0,
            total: row.total || 0,
            paid: row.paid || 0,
            executedService: row.executed_service || '',
            warrantyTerm: row.warranty_term || '',
            checklistTextos: parseJsonArraySafe(row.checklist_json)
        })));
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Erro ao buscar OS' });
    }
});

app.post('/api/os', async (req, res) => {
    const data = req.body || {};
    try {
        const osNumber = String(data.osNumber || '001');
        const client = String(data.client || 'Cliente');
        const phone = String(data.phone || '');
        const item = String(data.item || '');
        const reportedDefect = String(data.reportedDefect || '');
        const date = String(data.date || new Date().toISOString().split('T')[0]);
        const deadline = String(data.deadline || '');
        const status = String(data.status || 'Em Andamento');
        const laborCost = isNaN(parseFloat(data.laborCost)) ? 0 : parseFloat(data.laborCost);
        const partsCost = isNaN(parseFloat(data.partsCost)) ? 0 : parseFloat(data.partsCost);
        const total = isNaN(parseFloat(data.total)) ? (laborCost + partsCost) : parseFloat(data.total);
        const paid = isNaN(parseFloat(data.paid)) ? 0 : parseFloat(data.paid);
        const executedService = String(data.executedService || '');
        const warrantyTerm = String(data.warrantyTerm || '');
        const chk = data.checklistTextos ? JSON.stringify(data.checklistTextos) : '[]';

        if (data.id && !isNaN(parseInt(data.id, 10))) {
            await pool.query(
                `UPDATE os_v2 SET os_number=$1, client=$2, phone=$3, item=$4, reported_defect=$5, date=$6, deadline=$7, status=$8, labor_cost=$9, parts_cost=$10, total=$11, paid=$12, executed_service=$13, warranty_term=$14, checklist_json=$15 WHERE id=$16`,
                [osNumber, client, phone, item, reportedDefect, date, deadline, status, laborCost, partsCost, total, paid, executedService, warrantyTerm, chk, parseInt(data.id, 10)]
            );
            res.json({ success: true, id: data.id.toString() });
        } else {
            const result = await pool.query(
                `INSERT INTO os_v2 (os_number, client, phone, item, reported_defect, date, deadline, status, labor_cost, parts_cost, total, paid, executed_service, warranty_term, checklist_json) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id;`,
                [osNumber, client, phone, item, reportedDefect, date, deadline, status, laborCost, partsCost, total, paid, executedService, warrantyTerm, chk]
            );
            res.json({ success: true, id: result.rows[0].id.toString() });
        }
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, error: 'Erro ao salvar OS' });
    }
});

app.delete('/api/os/:id', async (req, res) => {
    try {
        await pool.query('DELETE FROM os_v2 WHERE id = $1', [parseInt(req.params.id, 10)]);
        res.json({ success: true });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, error: 'Erro ao excluir OS' });
    }
});

// --- ROTAS DE PEDIDOS / PRODUÇÃO ---
async function handleGetPedidos(req, res) {
    try {
        const result = await pool.query('SELECT * FROM pedidos_v2 ORDER BY id DESC');
        res.json(result.rows.map(row => ({
            id: row.id.toString(),
            osNumber: row.os_number || String(row.id).padStart(4, '0'),
            client: row.client || '',
            phone: row.phone || '',
            product: row.product || '',
            startDate: row.start_date || '',
            deadline: row.deadline || '',
            status: row.status || 'Em produção',
            financialStatus: row.financial_status || 'Pendente',
            responsible: row.responsible || 'Rafael',
            total: row.total || 0,
            cost: row.cost || 0,
            paid: row.paid || 0,
            paymentMethod: row.payment_method || 'Pix',
            notes: row.notes || '',
            commissionPaid: Boolean(row.commission_paid),
            commissionPaidDate: row.commission_paid_date || ''
        })));
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Erro ao buscar pedidos' });
    }
}

async function handlePostPedidos(req, res) {
    const data = req.body || {};
    const clientDb = await pool.connect();

    try {
        await clientDb.query('BEGIN');

        const client = String(data.client || 'Cliente');
        const phone = String(data.phone || '');
        const product = String(data.product || 'Produto 3D');
        const startDate = String(data.startDate || new Date().toISOString().split('T')[0]);
        const deadline = String(data.deadline || startDate);
        const status = String(data.status || 'Em produção');
        const financialStatus = String(data.financialStatus || 'Pendente');
        const responsible = String(data.responsible || 'Rafael');
        const total = isNaN(parseFloat(data.total)) ? 0 : parseFloat(data.total);
        const cost = isNaN(parseFloat(data.cost)) ? 0 : parseFloat(data.cost);
        const paid = isNaN(parseFloat(data.paid)) ? 0 : parseFloat(data.paid);
        const paymentMethod = String(data.paymentMethod || 'Pix').trim() || 'Pix';
        const notes = String(data.notes || '');
        const skipCaixaLog = Boolean(data.skipCaixaLog);
        const hojeStr = new Date().toISOString().split('T')[0];
        const paymentDate = String(data.paymentDate || hojeStr).trim() || hojeStr;
        const horaLancamento = new Date().toTimeString().split(' ')[0].slice(0, 5);

        let rawOsNumber = String(data.osNumber || '').trim();
        if (!rawOsNumber) {
            const maxRes = await clientDb.query('SELECT os_number FROM pedidos_v2');
            let maxSeq = 0;
            maxRes.rows.forEach(r => {
                const n = parseInt(String(r.os_number || '').replace(/\D/g, ''), 10);
                if (!isNaN(n) && n > maxSeq && n < 5000) maxSeq = n;
            });
            rawOsNumber = String(maxSeq + 1).padStart(4, '0');
        } else {
            const parsedNum = parseInt(rawOsNumber.replace(/\D/g, ''), 10);
            if (!isNaN(parsedNum) && parsedNum > 0) {
                rawOsNumber = String(parsedNum).padStart(4, '0');
            }
        }

        const isNewOrder = !(data.id && !isNaN(parseInt(data.id, 10)));
        let pedidoIdSalvo = '';

        if (!isNewOrder) {
            const pedidoIdNum = parseInt(data.id, 10);
            pedidoIdSalvo = pedidoIdNum.toString();

            const atualRes = await clientDb.query(
                'SELECT paid FROM pedidos_v2 WHERE id = $1',
                [pedidoIdNum]
            );
            const paidAnterior = atualRes.rows.length
                ? (parseFloat(atualRes.rows[0].paid) || 0)
                : 0;

            await clientDb.query(
                `UPDATE pedidos_v2 SET os_number=$1, client=$2, phone=$3, product=$4, start_date=$5, deadline=$6, status=$7, financial_status=$8, responsible=$9, total=$10, cost=$11, paid=$12, payment_method=$13, notes=$14 WHERE id=$15`,
                [rawOsNumber, client, phone, product, startDate, deadline, status, financialStatus, responsible, total, cost, paid, paymentMethod, notes, pedidoIdNum]
            );

            if (!skipCaixaLog) {
                const diferencaPaga = Number((paid - paidAnterior).toFixed(2));
                if (diferencaPaga > 0) {
                    const tipoLancamento = (total > 0 && paid >= total)
                        ? 'Pagamento Final do Serviço / Pedido'
                        : (paidAnterior > 0 ? 'Complemento de Pagamento / Pedido' : 'Entrada de Serviço / Pedido');
                    const descricaoCaixa = `${tipoLancamento} — #${rawOsNumber} (${client} - ${product})`;
                    const obsCaixa = `Recebido em ${paymentDate} (${diferencaPaga.toFixed(2)}; acumulado ${paid.toFixed(2)} de ${total.toFixed(2)})`;

                    await clientDb.query(
                        `INSERT INTO public.caixa_entradas
                         (data_lancamento, hora_lancamento, pedido_id, pedido_os, tipo_lancamento, descricao, categoria, forma_pagamento, valor, observacao)
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
                        [
                            paymentDate,
                            horaLancamento,
                            pedidoIdSalvo,
                            rawOsNumber,
                            tipoLancamento,
                            descricaoCaixa,
                            'Impressão 3D / Pedido',
                            paymentMethod,
                            diferencaPaga,
                            obsCaixa
                        ]
                    );
                } else if (diferencaPaga < 0) {
                    await clientDb.query(
                        'DELETE FROM public.caixa_entradas WHERE pedido_id = $1',
                        [pedidoIdSalvo]
                    );
                    if (paid > 0) {
                        const tipoLancamento = (total > 0 && paid >= total)
                            ? 'Pagamento Final do Serviço / Pedido'
                            : 'Entrada de Serviço / Pedido';
                        await clientDb.query(
                            `INSERT INTO public.caixa_entradas
                             (data_lancamento, hora_lancamento, pedido_id, pedido_os, tipo_lancamento, descricao, categoria, forma_pagamento, valor, observacao)
                             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
                            [
                                startDate,
                                horaLancamento,
                                pedidoIdSalvo,
                                rawOsNumber,
                                tipoLancamento,
                                `${tipoLancamento} — #${rawOsNumber} (${client} - ${product})`,
                                'Impressão 3D / Pedido',
                                paymentMethod,
                                paid,
                                `Ajuste manual de valor pago (${paid.toFixed(2)} de ${total.toFixed(2)})`
                            ]
                        );
                    }
                }
            }
        } else {
            const result = await clientDb.query(
                `INSERT INTO pedidos_v2 (os_number, client, phone, product, start_date, deadline, status, financial_status, responsible, total, cost, paid, payment_method, notes, commission_paid, commission_paid_date) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,FALSE,'') RETURNING id;`,
                [rawOsNumber, client, phone, product, startDate, deadline, status, financialStatus, responsible, total, cost, paid, paymentMethod, notes]
            );
            pedidoIdSalvo = result.rows[0].id.toString();

            if (!skipCaixaLog && paid > 0) {
                const tipoLancamento = (total > 0 && paid >= total)
                    ? 'Pagamento Final do Serviço / Pedido'
                    : 'Entrada de Serviço / Pedido';
                const descricaoCaixa = `${tipoLancamento} — #${rawOsNumber} (${client} - ${product})`;
                const obsCaixa = (total > 0 && paid < total)
                    ? `Entrada na abertura (${paid.toFixed(2)} de ${total.toFixed(2)})`
                    : `Pagamento integral na abertura (${paid.toFixed(2)})`;

                await clientDb.query(
                    `INSERT INTO public.caixa_entradas
                     (data_lancamento, hora_lancamento, pedido_id, pedido_os, tipo_lancamento, descricao, categoria, forma_pagamento, valor, observacao)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
                    [
                        startDate,
                        horaLancamento,
                        pedidoIdSalvo,
                        rawOsNumber,
                        tipoLancamento,
                        descricaoCaixa,
                        'Impressão 3D / Pedido',
                        paymentMethod,
                        paid,
                        obsCaixa
                    ]
                );
            }
        }

        await clientDb.query('COMMIT');
        res.json({ success: true, id: pedidoIdSalvo, pedidoId: pedidoIdSalvo, osNumber: rawOsNumber });
    } catch (err) {
        await clientDb.query('ROLLBACK');
        console.error('Erro ao salvar pedido:', err);
        res.status(500).json({ success: false, error: 'Erro ao salvar pedido' });
    } finally {
        clientDb.release();
    }
}

async function handleDeletePedidos(req, res) {
    const clientDb = await pool.connect();
    try {
        await clientDb.query('BEGIN');
        await clientDb.query('DELETE FROM public.caixa_entradas WHERE pedido_id = $1', [String(req.params.id)]);
        await clientDb.query('DELETE FROM pedidos_v2 WHERE id = $1', [parseInt(req.params.id, 10)]);
        await clientDb.query('COMMIT');
        res.json({ success: true });
    } catch (err) {
        await clientDb.query('ROLLBACK');
        console.error(err);
        res.status(500).json({ success: false, error: 'Erro ao excluir pedido' });
    } finally {
        clientDb.release();
    }
}

// Rota protegida: somente Admin pode dar baixa ou estornar comissão
app.post('/api/orders/commission-pay', async (req, res) => {
    if (!isAdminRequest(req)) {
        return res.status(403).json({ success: false, error: 'Acesso restrito ao Administrador.' });
    }

    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(x => parseInt(x, 10)).filter(n => !isNaN(n)) : [];
    const paid = Boolean(req.body?.paid);
    const paidDate = paid ? (String(req.body?.date || new Date().toISOString().split('T')[0])) : '';

    if (!ids.length) {
        return res.status(400).json({ success: false, error: 'Nenhum pedido selecionado' });
    }

    try {
        await pool.query(
            `UPDATE pedidos_v2 SET commission_paid = $1, commission_paid_date = $2 WHERE id = ANY($3::int[])`,
            [paid, paidDate, ids]
        );
        res.json({ success: true, updated: ids.length });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, error: 'Erro ao atualizar status de comissão' });
    }
});

app.get('/api/pedidos', handleGetPedidos);
app.post('/api/pedidos', handlePostPedidos);
app.delete('/api/pedidos/:id', handleDeletePedidos);

app.get('/api/orders', handleGetPedidos);
app.post('/api/orders', handlePostPedidos);
app.delete('/api/orders/:id', handleDeletePedidos);

// --- ROTAS DE DESPESAS OPERACIONAIS (expenses_v2) ---
app.get('/api/expenses', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM expenses_v2 ORDER BY date DESC, id DESC');
        res.json(result.rows.map(row => ({
            id: row.id.toString(),
            desc: row.description || '',
            category: row.category || 'Outros',
            date: row.date || '',
            amount: row.amount || 0,
            method: row.payment_method || 'Pix'
        })));
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Erro ao buscar despesas' });
    }
});

app.post('/api/expenses', async (req, res) => {
    const data = req.body || {};
    try {
        const description = String(data.desc || data.description || 'Despesa');
        const category = String(data.category || 'Outros');
        const date = String(data.date || new Date().toISOString().split('T')[0]);
        const amount = isNaN(parseFloat(data.amount)) ? 0 : parseFloat(data.amount);
        const paymentMethod = String(data.method || data.paymentMethod || 'Pix');

        if (data.id && !isNaN(parseInt(data.id, 10))) {
            await pool.query(
                `UPDATE expenses_v2 SET description=$1, category=$2, date=$3, amount=$4, payment_method=$5 WHERE id=$6`,
                [description, category, date, amount, paymentMethod, parseInt(data.id, 10)]
            );
            res.json({ success: true, id: data.id.toString() });
        } else {
            const result = await pool.query(
                `INSERT INTO expenses_v2 (description, category, date, amount, payment_method) VALUES ($1,$2,$3,$4,$5) RETURNING id;`,
                [description, category, date, amount, paymentMethod]
            );
            res.json({ success: true, id: result.rows[0].id.toString() });
        }
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, error: 'Erro ao salvar despesa' });
    }
});

app.delete('/api/expenses/:id', async (req, res) => {
    try {
        await pool.query('DELETE FROM expenses_v2 WHERE id = $1', [parseInt(req.params.id, 10)]);
        res.json({ success: true });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, error: 'Erro ao excluir despesa' });
    }
});

// --- ROTAS DE CONTROLE DE IMPRESSORAS VENDIDAS (printers_v4) ---
app.get('/api/printers', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM printers_v4 ORDER BY id DESC');
        res.json(result.rows.map(row => ({
            id: row.id.toString(),
            model: row.model || '',
            serial: row.serial || '',
            supplier: row.supplier || '',
            client: row.client || '',
            contact: row.contact || '',
            valor: row.valor || 0,
            date: row.date || '',
            initialHours: row.initial_hours || 0,
            notes: row.notes || '',
            history: parseJsonArraySafe(row.history_json)
        })));
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Erro ao buscar impressoras' });
    }
});

app.post('/api/printers', async (req, res) => {
    const data = req.body || {};
    try {
        const model = String(data.model || 'Impressora 3D');
        const serial = String(data.serial || '');
        const supplier = String(data.supplier || '');
        const client = String(data.client || 'Cliente');
        const contact = String(data.contact || '');
        const valor = isNaN(parseFloat(data.valor)) ? 0 : parseFloat(data.valor);
        const date = String(data.date || new Date().toISOString().split('T')[0]);
        const initialHours = isNaN(parseFloat(data.initialHours)) ? 0 : parseFloat(data.initialHours);
        const notes = String(data.notes || '');
        const historyJson = data.history ? JSON.stringify(data.history) : '[]';

        if (data.id && !isNaN(parseInt(data.id, 10))) {
            await pool.query(
                `UPDATE printers_v4 SET model=$1, serial=$2, supplier=$3, client=$4, contact=$5, valor=$6, date=$7, initial_hours=$8, notes=$9, history_json=$10 WHERE id=$11`,
                [model, serial, supplier, client, contact, valor, date, initialHours, notes, historyJson, parseInt(data.id, 10)]
            );
            res.json({ success: true, id: data.id.toString() });
        } else {
            const result = await pool.query(
                `INSERT INTO printers_v4 (model, serial, supplier, client, contact, valor, date, initial_hours, notes, history_json) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id;`,
                [model, serial, supplier, client, contact, valor, date, initialHours, notes, historyJson]
            );
            res.json({ success: true, id: result.rows[0].id.toString() });
        }
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, error: 'Erro ao salvar impressora' });
    }
});

app.delete('/api/printers/:id', async (req, res) => {
    try {
        await pool.query('DELETE FROM printers_v4 WHERE id = $1', [parseInt(req.params.id, 10)]);
        res.json({ success: true });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, error: 'Erro ao excluir impressora' });
    }
});

app.listen(PORT, () => console.log(`Servidor rodando na porta ${PORT} com PostgreSQL`));
