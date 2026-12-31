// ============================================================
//  SINCRONIZADOR BEPE DASHBOARD — Google Apps Script
//  Instalar: Extensões > Apps Script > colar este código
//  Depois executar UMA VEZ a função: configurarGatilhos()
// ============================================================

const FIREBASE_URL = 'https://bepe-dashboard-default-rtdb.firebaseio.com';
const NOME_ABA     = 'EFETIVO 2025'; // nome exato da aba (sem sensibilidade a maiúsculas)

// Autenticacao pelo segredo do banco.
//
// A primeira tentativa foi via ScriptApp.getOAuthToken(), que nao guarda
// segredo nenhum. O Firebase recusou com "Unauthorized request." porque a
// planilha roda como bepefetivo@gmail.com, conta que nao tem acesso ao projeto
// bepe-dashboard. Enquanto as contas nao forem consolidadas, o segredo resolve.
//
// O valor fica em Propriedades do Script, nunca no codigo e nunca no GitHub.
//
// O segredo passa por cima das regras do banco (firebase/database.rules.json),
// que fecham /efetivo e /meta para qualquer gravacao vinda do site. Por isso:
//   - trocar o segredo no console exige atualizar FIREBASE_SECRET aqui, ou a
//     sincronizacao para (e o e-mail de falha avisa);
//   - trocar o segredo por outra credencial que obedeca as regras exige liberar
//     essa credencial nas regras antes, ou a sincronizacao para.
// Quem pode editar este Apps Script consegue ler o segredo: e' acesso total
// ao banco. Mantenha a lista de editores da planilha curta.
function segredoFirebase() {
  const s = PropertiesService.getScriptProperties().getProperty('FIREBASE_SECRET');
  if (!s) {
    throw new Error('Propriedade FIREBASE_SECRET nao configurada. '
      + 'Apps Script > Configuracoes do projeto > Propriedades do script.');
  }
  return s;
}

// Monta a URL ja' autenticada. Ex.: urlFB('/efetivo.json')
function urlFB(caminho) {
  return FIREBASE_URL + caminho + '?auth=' + encodeURIComponent(segredoFirebase());
}

// Avisa por e-mail quando a sincronização tem problema. Sem isso a falha é
// silenciosa: o gatilho roda sozinho e ninguém lê o Logger.
//
// O gatilho roda a cada 10 minutos e a cada edicao. Sem limite, um problema que
// dura um dia vira centenas de e-mails iguais -- a cota diaria do Gmail acaba e
// o aviso que importa deixa de sair. O mesmo aviso sai no maximo 1 vez a cada
// 24h; se o conteudo mudar, sai na hora.
//
// parada = true: nada foi gravado e o dashboard ficou com dado velho.
// parada = false: a sincronizacao continuou, mas a planilha pede correcao.
const INTERVALO_AVISO_MS = 24 * 60 * 60 * 1000;

function avisarFalha(assunto, detalhe, parada) {
  const props = PropertiesService.getScriptProperties();
  const chave = 'AVISO_' + assunto.replace(/[^A-Za-z0-9]/g, '_');
  const marca = impressaoDigital(detalhe);
  let anterior = null;
  try { anterior = JSON.parse(props.getProperty(chave) || 'null'); } catch (e) {}
  if (anterior && anterior.marca === marca && Date.now() - anterior.em < INTERVALO_AVISO_MS) {
    Logger.log('Aviso "' + assunto + '" igual ao enviado nas ultimas 24h: nao repetido.');
    return;
  }
  try {
    MailApp.sendEmail(
      Session.getEffectiveUser().getEmail(),
      '[BEPE Dashboard] ' + assunto,
      [parada
        ? 'A sincronizacao da planilha com o dashboard PAROU. Nada foi gravado.'
        : 'A sincronizacao continua funcionando, mas a planilha precisa de correcao.',
       '', detalhe, '',
       parada
        ? 'O dashboard esta exibindo dados desatualizados ate a correcao.'
        : 'Este aviso se repete no maximo uma vez por dia enquanto o problema existir.'].join('\n')
    );
    props.setProperty(chave, JSON.stringify({ marca: marca, em: Date.now() }));
  } catch (e) {
    Logger.log('Não consegui enviar o e-mail de alerta: ' + e.message);
  }
}

function impressaoDigital(texto) {
  const s = String(texto);
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36) + '-' + s.length;
}

// Cabecalho sem acento, sem caractere especial e em maiusculas.
function normalizar(s) {
  return String(s).trim().toUpperCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')  // remove acentos
    .replace(/[^A-Z0-9 ]/g, ' ')                        // remove especiais
    .replace(/\s+/g, ' ').trim();
}

// 0 -> A, 25 -> Z, 26 -> AA
function letraColuna(i) {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + (n - 1) % 26) + s;
  return s;
}

// Sem estas tres colunas nenhum militar e' reconhecido e a sincronizacao inteira
// para. Foi o que aconteceu em dezembro de 2026: o titulo GH foi apagado da A1,
// todo mundo virou "sem posto" e o dashboard ficou 5 dias com dado velho.
// Se o titulo sumir, a coluna e' reconhecida pelo conteudo (ja' normalizado).
const COLUNAS_ESSENCIAIS = {
  gh:   { titulo: 'GH',   conteudo: function(v) { return /^(CEL|TEN CEL|MAJ|CAP|[12] ?TEN|ASP OF|SUB ?TEN|[123] ?SGT|CB|SD) PM$/.test(v); } },
  rg:   { titulo: 'RG',   conteudo: function(v) { return /^[0-9]{3,7}$/.test(v.replace(/ /g, '')); } },
  nome: { titulo: 'NOME', conteudo: function(v) { return /^[A-Z]{2,}( [A-Z]+)+$/.test(v); } },
};

// Procura so' entre as colunas SEM titulo, e so' aceita se UMA coluna combinar:
// 90% ou mais das celulas preenchidas no formato esperado, e ao menos 10 delas.
// Duas candidatas, ou nenhuma, e' duvida -- e na duvida o script nao chuta.
function acharPeloConteudo(dados, cabecalho, conteudo, ocupadas) {
  const candidatas = [];
  for (let c = 0; c < cabecalho.length; c++) {
    if (cabecalho[c] !== '' || ocupadas.indexOf(c) >= 0) continue;
    let preenchidas = 0, combinam = 0;
    for (let i = 1; i < dados.length; i++) {
      const v = normalizar(dados[i][c]);
      if (!v) continue;
      preenchidas++;
      if (conteudo(v)) combinam++;
    }
    if (preenchidas >= 10 && combinam / preenchidas >= 0.9) candidatas.push(c);
  }
  return candidatas.length === 1 ? candidatas[0] : -1;
}

// ------------------------------------------------------------
//  FUNÇÃO PRINCIPAL
// ------------------------------------------------------------
function sincronizarComFirebase() {
  try {
    // 1. Encontrar a aba "EFETIVO 2025" pelo nome
    const ss    = SpreadsheetApp.getActiveSpreadsheet();
    let   sheet = null;

    for (const s of ss.getSheets()) {
      if (s.getName().trim().toUpperCase() === NOME_ABA.toUpperCase()) {
        sheet = s; break;
      }
    }
    if (!sheet) {
      Logger.log('❌ Aba "' + NOME_ABA + '" não encontrada.');
      Logger.log('Abas disponíveis: ' + ss.getSheets().map(s => s.getName()).join(', '));
      avisarFalha('Sincronizacao parada: aba nao encontrada',
        'Nao existe aba chamada "' + NOME_ABA + '". Abas da planilha: '
        + ss.getSheets().map(s => s.getName()).join(', ')
        + '. Se a aba foi renomeada, volte ao nome antigo ou ajuste NOME_ABA no script.', true);
      return;
    }
    Logger.log('✅ Aba encontrada: "' + sheet.getName() + '" (gid=' + sheet.getSheetId() + ')');

    // 2. Ler todos os dados
    const dados = sheet.getDataRange().getValues();
    if (dados.length < 2) { Logger.log('Planilha sem dados.'); return; }

    // 3. Detectar colunas pelo cabeçalho (sem acento, sem caractere especial)
    const cabecalho = dados[0].map(normalizar);
    const col       = (nome) => cabecalho.indexOf(normalizar(nome));

    // Aceita variantes do mesmo cabecalho. As colunas de equipamento se chamam
    // ARMA e COLETE na planilha, mas o script procurava ARMA ACAUTELADA e
    // COLETE ACAUTELADO -- nao achava, devolvia -1, e os dois campos ficaram
    // congelados no Firebase sem ninguem perceber.
    const colAlt = function() {
      for (var i = 0; i < arguments.length; i++) {
        var idx = col(arguments[i]);
        if (idx >= 0) return idx;
      }
      return -1;
    };

    const C = {
      gh:     colAlt('GH', 'POSTO GRADUACAO', 'POSTO GRAD', 'POSTO'),
      rg:     col('RG'),
      id:     col('ID FUNCIONAL'),
      nome:   colAlt('NOME', 'NOME COMPLETO'),
      cia:    col('COMPANHIA'),
      funcao: col('FUNCAO'),
      sit:    col('SITUACAO SANITARIA'),
      de:     col('DE'),
      ate:    col('ATE'),
      arma:   colAlt('ARMA', 'ARMA ACAUTELADA', 'ARMAMENTO'),
      colete: colAlt('COLETE', 'COLETE ACAUTELADO'),
      ferias: colAlt('FERIAS VENCIDAS', 'FERIAS'),
      cppd:   colAlt('CPPD'),
    };
    // Titulo de coluna essencial apagado: reconhece pelo conteudo e segue.
    const recuperadas = [];
    Object.keys(COLUNAS_ESSENCIAIS).forEach(function(k) {
      if (C[k] >= 0) return;
      const ocupadas = Object.keys(C).map(function(x) { return C[x]; }).filter(function(i) { return i >= 0; });
      const idx = acharPeloConteudo(dados, cabecalho, COLUNAS_ESSENCIAIS[k].conteudo, ocupadas);
      if (idx < 0) return;
      C[k] = idx;
      recuperadas.push('o titulo ' + COLUNAS_ESSENCIAIS[k].titulo + ' sumiu da celula '
        + letraColuna(idx) + '1');
    });
    Logger.log('Colunas detectadas: ' + JSON.stringify(C));

    if (recuperadas.length > 0) {
      const varias = recuperadas.length > 1;
      const aviso = 'Na aba ' + sheet.getName() + ', ' + recuperadas.join('; ') + '. '
        + (varias ? 'As colunas foram reconhecidas' : 'A coluna foi reconhecida')
        + ' pelo conteudo e a sincronizacao continuou. Digite '
        + (varias ? 'os titulos' : 'o titulo') + ' de volta: se outra coluna ficar sem '
        + 'titulo, o reconhecimento pode deixar de funcionar.';
      Logger.log('⚠️ ' + aviso);
      avisarFalha('Titulo de coluna apagado na planilha', aviso, false);
    }

    // Sem posto, RG ou nome nenhuma linha e' aproveitada: parar aqui, com o
    // motivo certo, em vez de "descartar" o efetivo inteiro linha por linha.
    const essenciaisFaltando = Object.keys(COLUNAS_ESSENCIAIS).filter(function(k) { return C[k] < 0; });
    if (essenciaisFaltando.length > 0) {
      const aviso = 'Nao encontrei na linha 1 da aba ' + sheet.getName() + ' o titulo de: '
        + essenciaisFaltando.map(function(k) { return COLUNAS_ESSENCIAIS[k].titulo; }).join(', ')
        + '. Confira se o titulo foi apagado ou renomeado e digite-o de volta. '
        + 'Titulos lidos: ' + cabecalho.filter(String).join(' | ');
      Logger.log('❌ ' + aviso);
      avisarFalha('Sincronizacao parada: coluna essencial sem titulo', aviso, true);
      return;
    }

    // Coluna nao encontrada = campo congelado no valor antigo do Firebase.
    // Antes isso passava despercebido; agora grita no log e por e-mail.
    const faltando = Object.keys(C).filter(function(k) { return C[k] < 0; });
    if (faltando.length > 0) {
      const aviso = 'Colunas nao encontradas na planilha: ' + faltando.join(', ')
        + '. Esses campos NAO serao atualizados e ficarao com o valor antigo. '
        + 'Cabecalhos lidos: ' + cabecalho.filter(String).join(' | ');
      Logger.log('⚠️ ' + aviso);
      avisarFalha('Coluna ausente na planilha', aviso, false);
    }

    // 4. Buscar dados atuais do Firebase para preservar abono e obs
    const fbResp = UrlFetchApp.fetch(urlFB('/efetivo.json'), {
      method: 'get', muteHttpExceptions: true
    });
    const mapaFB = {};
    if (fbResp.getResponseCode() === 200) {
      const parsed = JSON.parse(fbResp.getContentText());
      if (parsed) {
        const arr = Array.isArray(parsed) ? parsed : Object.values(parsed);
        arr.forEach(m => {
          if (m && m.rg) mapaFB[String(m.rg).replace(/[.\-\s]/g, '').trim()] = m;
        });
        Logger.log('Firebase: ' + arr.length + ' registros carregados para preservar abono/obs.');
      }
    }

    // 5. Montar array de militares com filtros
    const pegaValor = (row, idx, fallback) =>
      idx >= 0 ? String(row[idx]).trim() : (fallback || '');

    const militares = [];
    const rgsVistos = new Set();
    const descartadosComNome = [];
    let pulados     = 0;

    for (let i = 1; i < dados.length; i++) {
      const r    = dados[i];
      const gh   = C.gh   >= 0 ? String(r[C.gh]).trim()  : '';
      const nome = C.nome >= 0 ? String(r[C.nome]).trim() : '';
      const rg   = C.rg   >= 0 ? String(r[C.rg]).replace(/[.\-\s]/g, '').trim() : '';

      // ── FILTROS ──────────────────────────────────────────────
      // Descartar linha SEM nome e' rotina: sao subtotais e separadores.
      // Descartar linha COM nome e' um militar sumindo do efetivo, e precisa
      // ser denunciado. Foi assim que um 3 SGT ficou de fora por ter
      // o mesmo RG de um SUBTEN -- o contador dizia "12 ignoradas" e
      // ninguem sabia quais.
      const linhaPlanilha = i + 1;
      const denunciar = (motivo) => {
        if (nome) descartadosComNome.push(
          'linha ' + linhaPlanilha + ': ' + motivo
          + ' | GH="' + gh + '" NOME="' + nome + '" RG="' + rg + '"');
      };

      // Legenda no fim da planilha ("CURSO COP", "PASSOU PELA SASP"...): so' tem
      // texto na coluna do nome. Um militar sem posto teria RG, companhia ou outro
      // dado preenchido, e esse continua sendo denunciado.
      const soTexto = !gh && !rg && ['id', 'cia', 'funcao', 'sit', 'de', 'ate', 'arma', 'colete', 'ferias', 'cppd']
        .every(function(k) { return C[k] < 0 || String(r[C[k]]).trim() === ''; });
      if (soTexto) { pulados++; continue; }

      if (!gh)   { denunciar('sem GH'); pulados++; continue; }
      if (!nome) { pulados++; continue; }  // sem nome (subtotais)
      if (!rg || rg.length < 3) { denunciar('RG vazio ou curto demais'); pulados++; continue; }
      if (nome.toUpperCase().startsWith('BOL')) { pulados++; continue; } // registro de boletim
      if (nome.toUpperCase() === 'CIVIL')        { pulados++; continue; }
      if (rgsVistos.has(rg)) {
        denunciar('RG DUPLICADO (ja usado por outro militar nesta planilha)');
        pulados++; continue;
      }
      // ─────────────────────────────────────────────────────────

      rgsVistos.add(rg);
      const ex = mapaFB[rg] || {};

      militares.push({
        gh:     pegaValor(r, C.gh,     ex.gh),
        rg:     rg,
        id:     pegaValor(r, C.id,     ex.id),
        nome:   nome,
        cia:    pegaValor(r, C.cia,    ex.cia),
        funcao: pegaValor(r, C.funcao, ex.funcao),
        sit:    pegaValor(r, C.sit,    ex.sit),
        de:     pegaValor(r, C.de,     ex.de),
        ate:    pegaValor(r, C.ate,    ex.ate),
        arma:   pegaValor(r, C.arma,   ex.arma),
        colete: pegaValor(r, C.colete, ex.colete),
        ferias: pegaValor(r, C.ferias, ex.ferias),
        cppd:   pegaValor(r, C.cppd,   ex.cppd),
        abono:  ex.abono || '',   // preservado do Firebase
        obs:    ex.obs   || '',   // preservado do Firebase
      });
    }

    Logger.log('Militares válidos: ' + militares.length + ' | Linhas ignoradas: ' + pulados);

    if (descartadosComNome.length > 0) {
      const aviso = [
        descartadosComNome.length + ' linha(s) COM NOME foram descartadas.',
        'Esses militares NAO aparecem no dashboard:',
        ''
      ].concat(descartadosComNome).join('\n');
      Logger.log('⚠️ ' + aviso);
      avisarFalha('Militar descartado da sincronizacao', aviso, false);
    }

    if (militares.length === 0) {
      Logger.log('❌ Nenhum militar encontrado. Sincronização cancelada.');
      avisarFalha('Sincronizacao parada: nenhum militar valido',
        'Nenhuma linha da aba ' + sheet.getName() + ' passou nos filtros (posto, nome e RG). '
        + 'O dashboard continua com os dados da ultima sincronizacao.', true);
      return;
    }

    // 6. Enviar para o Firebase
    const putResp = UrlFetchApp.fetch(urlFB('/efetivo.json'), {
      method:      'put',
      contentType: 'application/json',
      payload:     JSON.stringify(militares),
      muteHttpExceptions: true
    });

    if (putResp.getResponseCode() === 200) {
      // Carimbo da sincronização REAL. O dashboard passa a exibir esta hora
      // em vez do relógio do próprio navegador, que mentia quando a sync parava.
      // A resposta E' conferida: gravar isto sem checar seria repetir a falha
      // silenciosa que este script existe para eliminar.
      const metaResp = UrlFetchApp.fetch(urlFB('/meta/ultimaSync.json'), {
        method:      'put',
        contentType: 'application/json',
        payload:     JSON.stringify(new Date().toISOString()),
        muteHttpExceptions: true
      });
      if (metaResp.getResponseCode() !== 200) {
        Logger.log('⚠️ Carimbo de sincronização recusado (' + metaResp.getResponseCode()
          + '): ' + metaResp.getContentText().substring(0, 200));
        Logger.log('   O efetivo foi enviado normalmente, mas o cabeçalho do dashboard');
        Logger.log('   não vai mostrar a hora real até /meta ser liberado nas regras.');
      }
      Logger.log('✅ Sincronização concluída: ' + militares.length + ' militares enviados ao Firebase.');
    } else {
      const erro = putResp.getResponseCode() + ' — ' + putResp.getContentText().substring(0, 300);
      Logger.log('❌ Erro Firebase: ' + erro);
      avisarFalha('Falha ao gravar no Firebase', erro, true);
    }

  } catch (e) {
    Logger.log('❌ Exceção: ' + e.message + '\n' + e.stack);
    // Erro inesperado tambem parava a sincronizacao em silencio.
    avisarFalha('Sincronizacao parada: erro inesperado', e.message, true);
  }
}

// ------------------------------------------------------------
//  CONFIGURAR GATILHOS — executar UMA ÚNICA VEZ após instalar
// ------------------------------------------------------------
function configurarGatilhos() {
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));

  ScriptApp.newTrigger('sincronizarComFirebase')
    .forSpreadsheet(SpreadsheetApp.getActive())
    .onEdit().create();

  ScriptApp.newTrigger('sincronizarComFirebase')
    .timeBased().everyMinutes(10).create();

  Logger.log('✅ Gatilhos criados: ao editar + a cada 10 minutos.');
}

// ------------------------------------------------------------
//  TESTAR — rodar manualmente para verificar
// ------------------------------------------------------------
function testarSincronizacao() {
  Logger.log('=== TESTE DE SINCRONIZAÇÃO ===');
  sincronizarComFirebase();
  Logger.log('=== FIM DO TESTE ===');
}
