-- Las dos imágenes que la tienda dibuja sola (origen 'auto/colores' y 'auto/guia', fotos generales) no cuentan para el tope de
-- fotos del producto: si lo contaran, un producto con las fotos llenas no podría tener su guía de talles.
-- `auto_hash` guarda un resumen de los datos con que se dibujó: si no cambió, no se vuelve a dibujar.
ALTER TABLE tienda.fotos ADD COLUMN auto_hash varchar(40);

CREATE OR REPLACE FUNCTION tienda.fotos_topes() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  colores    integer;
  de_color   integer;
  del_padre  integer;
BEGIN
  PERFORM 1 FROM tienda.productos WHERE id = NEW.producto_id FOR UPDATE;

  IF NEW.color_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM tienda.producto_colores WHERE id = NEW.color_id AND producto_id = NEW.producto_id
  ) THEN
    RAISE EXCEPTION 'El color % no es de este producto', NEW.color_id USING ERRCODE = 'foreign_key_violation';
  END IF;

  -- Las automáticas (generales, sin color) no tienen tope y no suman para el de las demás.
  IF NEW.origen LIKE 'auto/%' THEN RETURN NEW; END IF;

  SELECT count(*) INTO colores FROM tienda.producto_colores WHERE producto_id = NEW.producto_id;

  IF NEW.tipo = 'color' THEN
    SELECT count(*) INTO de_color FROM tienda.fotos
     WHERE producto_id = NEW.producto_id AND tipo = 'color' AND color_id = NEW.color_id
       AND id IS DISTINCT FROM NEW.id;
    IF de_color >= 5 THEN
      RAISE EXCEPTION 'Este color ya tiene 5 fotos' USING ERRCODE = 'check_violation', HINT = 'color_lleno';
    END IF;
  END IF;

  SELECT count(*) INTO del_padre FROM tienda.fotos
   WHERE producto_id = NEW.producto_id AND id IS DISTINCT FROM NEW.id AND COALESCE(origen, '') NOT LIKE 'auto/%';
  IF del_padre >= colores * 5 THEN
    RAISE EXCEPTION 'El producto ya tiene % fotos (5 por cada uno de sus % colores)', colores * 5, colores
      USING ERRCODE = 'check_violation', HINT = 'producto_lleno';
  END IF;

  RETURN NEW;
END $$;
