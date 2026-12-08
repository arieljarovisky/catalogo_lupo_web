/**
 * Traducciones al español de los textos que vienen de los PDF de Lupo Brasil.
 * Se aplican al cargar los productos (server.js → loadProducts), así data.js queda como está.
 *  - descripciones-es.json: descripción original en portugués → descripción en español.
 *  - nombres-es.json: nombre original en portugués → nombre en español (los nombres cambiados a mano en el admin siguen mandando).
 *  - TECH: las etiquetas de "Tecnología" vienen cortadas en pedazos ("Detalhes", "Refletivos");
 *    acá se juntan y se traducen ("Detalles reflectivos").
 *  - CATEGORIAS: categorías de los catálogos de Brasil.
 */
const DESCRIPCIONES = require('./descripciones-es.json');
const NOMBRES = require('./nombres-es.json');
const COLORES = require('./colores-es.json');

/** Nombre de color en español (los que ya están en español quedan igual). */
function translateColorName(name) {
  const key = String(name ?? '').trim();
  return Object.prototype.hasOwnProperty.call(COLORES, key) ? COLORES[key] : name;
}

// Frases de Tecnología. La clave son los pedazos unidos con espacio, sin "…" al final.
// Se prueba primero la combinación más larga (hasta 3 pedazos seguidos).
const TECH = {
  'Seamless': 'Sin costuras',
  'Seamless Dry': 'Seamless Dry',
  'Dry': 'Dry',
  'Top Duplo': 'Top doble',
  'Antimicrobial': 'Antimicrobiano',
  'Suporte Médio': 'Soporte medio',
  'Suporte Alto': 'Soporte alto',
  'Suporte Leve': 'Soporte leve',
  'Suporte': 'Soporte',
  'Detalhes Refletivos': 'Detalles reflectivos',
  'Detalhes': 'Detalles reflectivos',
  'Refletivos': 'Reflectivo',
  'Raschel': 'Raschel',
  'Fio Texturizad': 'Hilo texturizado',
  'Fio Respirável': 'Hilo respirable',
  'Bojo Removível': 'Taza removible',
  'Emana': 'Emana',
  'Cós Anatômico': 'Cintura anatómica',
  'Cós com Borda de': 'Cintura con borde de silicona',
  'Borda de Silicone': 'Borde de silicona',
  'Borda de': 'Borde de silicona',
  'Forro Interno': 'Forro interno',
  'Bolso no Cós': 'Bolsillo en la cintura',
  'Medidas Shorts': 'Medidas del short',
  'Bolso Interno': 'Bolsillo interno',
  'Bolso Lateral': 'Bolsillo lateral',
  'Shorts 31 c': 'Short de 31 cm',
  'Shorts Duplo': 'Short doble',
  'Comprimento do Short': 'Largo del short',
  'Comprimento do Short (5': 'Largo del short',
  'Comprimento do Short (4': 'Largo del short',
  'Toque Macio': 'Tacto suave',
  'Proteção UV 50+': 'Protección UV 50+',
  'Proteção UV 80+': 'Protección UV 80+',
  'Proteção UV 40+': 'Protección UV 40+',
  'Proteção UV': 'Protección UV',
  'Four Way Stretch': 'Elástico en 4 direcciones',
  'Compressão Alta': 'Compresión alta',
  'Compressão Média': 'Compresión media',
  'Compressão Leve': 'Compresión leve',
  'Compressão': 'Compresión',
  'Sensil Heat': 'Sensil Heat',
  'Sensil Breeze': 'Sensil Breeze',
  'Isolamento Térmico': 'Aislamiento térmico',
  'Amni® Virus Bac OFF': 'Amni Virus Bac Off',
  'Respirável': 'Respirable',
  'Seca rápido': 'Secado rápido',
  'Biodegradáve': 'Biodegradable',
  'Amni Soul ECO®': 'Amni Soul Eco®',
  'Repelente': 'Repelente de insectos',
  'Repele a água': 'Repele el agua',
  'Capuz Incluso': 'Capucha incluida',
  'Jaqueta que vira bolsa': 'Campera que se hace bolso',
  'Ziper Selado': 'Cierre sellado',
  'Puxador Ajustável': 'Tanca regulable',
  'Costas Nadador': 'Espalda nadadora',
  'Costas Regata': 'Espalda deportiva',
  'Para Baixas Temperaturas': 'Para bajas temperaturas',
  'Warm': 'Warm',
  'Warm LSport': 'Warm LSport',
  'Polegar Acomodado': 'Calce para el pulgar',
  'Anatômica': 'Anatómica',
  'Tecido Com Ventilação': 'Tela con ventilación',
  'Cano Curto': 'Caña corta',
  'Cano Médio': 'Caña media',
  'Cano Longo': 'Caña larga',
  'Cano invisível': 'Invisible',
  'Cano Extralongo': 'Caña extra larga',
  'Calcanhar Verdadeiro': 'Talón verdadero',
  'Atoalhada': 'De toalla',
  'BPA Free': 'Libre de BPA',
  'Parede Dupla': 'Doble pared',
  'Conservação de': 'Conserva la temperatura',
  'Forro de Algodão': 'Forro de algodón',
  'Algodão': 'Algodón',
  'Elastano': 'Elastano',
  'Microfibra': 'Microfibra',
  'Micromodal': 'Micromodal',
  'Modal': 'Modal',
  'Tecnofusão': 'Tecnofusión',
  'Aro E Bojo': 'Aro y taza',
  'Sustentação em Pontos': 'Sujeción por puntos',
  'Fio de Bambu': 'Hilo de bambú',
  'Maternidade': 'Maternidad',
  'Fio Brilhante': 'Hilo brillante',
  'Diminui Atrito Entre': 'Reduce el roce entre piernas',
  'Diminui E Modela A': 'Reduce y modela',
  'Barbatana': 'Ballenas',
  'Fecho Entre Pernas': 'Broche en la entrepierna',
  'Punho Soft': 'Puño soft',
  'Sem Punho': 'Sin puño',
  'Lã': 'Lana',
  'Antiderrapan': 'Antideslizante',
  'Dupla Camada': 'Doble capa',
  'Higienizada': 'Higienizada',
  'Pronta para': 'Lista para usar',
  'Pais e filhos': 'Padres e hijos',
  'Canelada': 'Acanalada',
  'Dedos Livres': 'Dedos libres',
  'Antiviral e Bacteriostáti': 'Antiviral y bacteriostática',
  'Silicone': 'Silicona'
};
const FIO = /^Fio (\d+)$/; // "Fio 20" → "20 denier" (pantimedias)

function cleanPiece(s) {
  return String(s || '').replace(/…$/, '').replace(/\s+/g, ' ').trim();
}

function translateTech(list) {
  if (!Array.isArray(list) || !list.length) return list || [];
  const parts = list.map(cleanPiece);
  const out = [];
  for (let i = 0; i < parts.length;) {
    let done = false;
    for (let n = Math.min(4, parts.length - i); n >= 1; n--) {
      const key = parts.slice(i, i + n).join(' ');
      if (Object.prototype.hasOwnProperty.call(TECH, key)) {
        out.push(TECH[key]);
        i += n;
        done = true;
        break;
      }
    }
    if (done) continue;
    const fio = parts[i].match(FIO);
    out.push(fio ? `${fio[1]} denier` : parts[i]);
    i += 1;
  }
  // "Detalhes" suelto y "Detalhes Refletivos" pueden dejar repetidos: se sacan.
  return [...new Set(out.filter(Boolean))];
}

const CATEGORIAS = {
  'Meias Baby': 'Medias baby',
  'Meias Kids': 'Medias kids',
  'ADULTO FEMININO': 'Adulto femenino',
  'ADULTO MASCULINO': 'Adulto masculino',
  'MÃE E FILHA': 'Madre e hija',
  'PAI E FILHO': 'Padre e hijo',
  'INFANTIL': 'Infantil',
  'FAMÍLIA': 'Familia',
  'UK': 'Ropa interior infantil',
  'TOPS FEMININOS': 'Tops femeninos',
  'BOT TOMS FEMININO': 'Calzas y shorts femeninos',
  '7 7 BOT TOMS FEMININO': 'Calzas y shorts femeninos',
  'MACACÃO/MACAQUINHO FEMININO': 'Enteritos femeninos',
  'REGATAS/T-SHIRTS FEMININO': 'Musculosas y remeras femeninas',
  'JAQUETAS FEMININO': 'Camperas femeninas',
  'REGATAS / CAMISETAS MASCULINO': 'Musculosas y remeras masculinas',
  'BOT TOMS MASCULINO': 'Calzas y shorts masculinos',
  'JAQUETA MASCULINO': 'Camperas masculinas',
  'SWIN': 'Natación',
  'ACESSÓRIOS': 'Accesorios',
  'LINGERIE BÁSICA SEM COSTURA': 'Lencería básica sin costuras',
  'LINGERIE CONFORTO SEM COSTURA': 'Lencería confort sin costuras',
  'LINGERIE CONFORTO ALGODÃO': 'Lencería confort de algodón',
  'LINGERIE TECHNOFUSÃO': 'Lencería tecnofusión',
  'LINGERIE BÁSICA': 'Lencería básica',
  'LINGERIE PREMIUM': 'Lencería premium',
  'LINGERIE CLÁSSICA BÁSICA MATERNIDADE': 'Lencería clásica y maternidad',
  'LINGERIE TREND SEM COSTURA': 'Lencería trend sin costuras',
  'LINGERIE TEEN SEM COSTURA': 'Lencería teen sin costuras',
  'LINGERIE TEEN CONFECCIONADOS': 'Lencería teen confeccionada',
  'LINGERIE CURVE SEM COSTURA': 'Lencería curve sin costuras',
  'LINGERIE CURVE CONFECCIONADOS': 'Lencería curve confeccionada',
  'LINGERIE SLIM SEM COSTURA': 'Lencería modeladora sin costuras',
  'BLUSAS SEM COSTURA': 'Remeras sin costuras',
  'BLUSAS CONFECCIONADOS': 'Remeras confeccionadas',
  'BODY': 'Bodies',
  'CONJUNTOS': 'Conjuntos',
  'MEIAS FEMININAS': 'Medias femeninas',
  '7 7 MEIAS FEMININAS': 'Medias femeninas',
  'Performance Ultra fina': 'Performance ultrafina',
  'Performance Movimento - Corrida Treino': 'Performance Movimento: running y entrenamiento',
  'Performance Máxima - Corrida Treino': 'Performance Máxima: running y entrenamiento',
  'Performance Movimento T ecnologia Emana': 'Performance Movimento con tecnología Emana',
  'Performance Especialidades Ioga / Estúdio': 'Performance: yoga y estudio',
  'Performance Especialidade Quebec T ecnologia Warn': 'Performance Quebec con tecnología Warm',
  'Performance Futebol': 'Performance fútbol',
  'Básicas': 'Básicas',
  'Básicas - Kits': 'Básicas en pack',
  'BOXER SEAMLESS': 'Bóxers sin costuras',
  'BOXER CONFECCIONADOS': 'Bóxers confeccionados',
  'SUNGA SEAMLESS': 'Sungas sin costuras',
  'SUNGA CONFECCIONADOS': 'Sungas confeccionadas',
  'SLIP SEAMLESS': 'Slips sin costuras',
  'SLIP CONFECCIONADOS': 'Slips confeccionados',
  'LONG LEG': 'Long leg',
  'CAMISETAS': 'Remeras',
  'SAMBA-CANÇÃO': 'Bóxers de tela',
  'MÁSCARA': 'Barbijos',
  'Meias Masculinas': 'Medias masculinas',
  'LINHA OPACA': 'Línea opaca',
  'LINHA FINA': 'Línea fina',
  'LINHA 3/4': 'Línea 3/4',
  'LINHA SEGUNDA PELE': 'Línea segunda piel',
  'LINHA ATRIBUTOS': 'Línea atributos',
  'LINHA TERAPÊUTICA': 'Línea terapéutica',
  'LEGGINGS SEM COSTURA': 'Calzas sin costuras',
  'CALÇAS COMFY': 'Pantalones Comfy',
  'Adulto Feminino': 'Adulto femenino',
  'Mãe e Filha': 'Madre e hija',
  'Família': 'Familia',
  'Adulto Masculino': 'Adulto masculino',
  'Pai e Filho': 'Padre e hijo'
};

/** Devuelve el producto con nombre, descripción, tecnología y categoría en español (no toca el original). */
function translateProduct(p) {
  if (!p) return p;
  const out = { ...p };
  if (p.name && Object.prototype.hasOwnProperty.call(NOMBRES, p.name)) out.name = NOMBRES[p.name];
  if (Array.isArray(p.colors)) out.colors = p.colors.map(c => {
      if (!c || !c.name) return c;
      const name = translateColorName(c.name);
      // sourceName: el nombre original, para cruzar con el stock de LupoHub.
      return name === c.name ? c : { ...c, name, sourceName: c.name };
    });
  if (p.description && Object.prototype.hasOwnProperty.call(DESCRIPCIONES, p.description)) {
    out.description = DESCRIPCIONES[p.description];
  }
  if (Array.isArray(p.tech) && p.tech.length) out.tech = translateTech(p.tech);
  if (p.category && Object.prototype.hasOwnProperty.call(CATEGORIAS, p.category)) {
    out.category = CATEGORIAS[p.category];
  }
  return out;
}

module.exports = { translateProduct, translateTech, translateColorName };
