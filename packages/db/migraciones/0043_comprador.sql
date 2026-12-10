-- Contador anónimo del cartel «¿compra mayorista o minorista?» y de las entradas a la tienda mayorista.
-- Sólo un total por día (hora argentina) y evento: sin IP, sin cookies, sin datos personales.
CREATE TABLE tienda.comprador_diario (
  dia    date NOT NULL,
  evento varchar(20) NOT NULL CHECK (evento IN ('cartel_visto', 'eligio_mayorista', 'eligio_minorista', 'cerro', 'entro_mayorista')),
  n      integer NOT NULL DEFAULT 0 CHECK (n >= 0),
  PRIMARY KEY (dia, evento)
);
