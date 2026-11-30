-- Topes de fotos, regla del dueño (2026-11-30): hasta 5 por color (todas las de ese color, de la prenda sola
-- o con modelo) y hasta 5 generales (sin color). Antes era un cupo común de 5 × colores, y un producto de un
-- solo color con sus 5 fotos no podía tener ninguna general.
-- Las automáticas (`auto/…`: tarjeta de colores y guía de talles) siguen sin tope y no cuentan.
CREATE OR REPLACE FUNCTION tienda.fotos_topes() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  n integer;
BEGIN
  PERFORM 1 FROM tienda.productos WHERE id = NEW.producto_id FOR UPDATE;

  IF NEW.color_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM tienda.producto_colores WHERE id = NEW.color_id AND producto_id = NEW.producto_id
  ) THEN
    RAISE EXCEPTION 'El color % no es de este producto', NEW.color_id USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF NEW.origen LIKE 'auto/%' THEN RETURN NEW; END IF;

  IF NEW.color_id IS NOT NULL THEN
    SELECT count(*) INTO n FROM tienda.fotos
     WHERE producto_id = NEW.producto_id AND color_id = NEW.color_id AND id IS DISTINCT FROM NEW.id;
    IF n >= 5 THEN
      RAISE EXCEPTION 'Este color ya tiene 5 fotos' USING ERRCODE = 'check_violation', HINT = 'color_lleno';
    END IF;
  ELSE
    SELECT count(*) INTO n FROM tienda.fotos
     WHERE producto_id = NEW.producto_id AND color_id IS NULL AND id IS DISTINCT FROM NEW.id
       AND COALESCE(origen, '') NOT LIKE 'auto/%';
    IF n >= 5 THEN
      RAISE EXCEPTION 'El producto ya tiene 5 fotos generales' USING ERRCODE = 'check_violation', HINT = 'generales_llenas';
    END IF;
  END IF;

  RETURN NEW;
END $$;
