/*M!999999\- enable the sandbox mode */ 
-- MariaDB dump 10.19  Distrib 10.11.14-MariaDB, for debian-linux-gnu (x86_64)
--
-- Host: localhost    Database: shop
-- ------------------------------------------------------
-- Server version	10.11.14-MariaDB-0ubuntu0.24.04.1

/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!40101 SET @OLD_CHARACTER_SET_RESULTS=@@CHARACTER_SET_RESULTS */;
/*!40101 SET @OLD_COLLATION_CONNECTION=@@COLLATION_CONNECTION */;
/*!40101 SET NAMES utf8mb4 */;
/*!40103 SET @OLD_TIME_ZONE=@@TIME_ZONE */;
/*!40103 SET TIME_ZONE='+00:00' */;
/*!40014 SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS, UNIQUE_CHECKS=0 */;
/*!40014 SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0 */;
/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;
/*!40111 SET @OLD_SQL_NOTES=@@SQL_NOTES, SQL_NOTES=0 */;

--
-- Table structure for table `customers`
--

DROP TABLE IF EXISTS `customers`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8mb4 */;
CREATE TABLE `customers` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `Full Name` varchar(80) NOT NULL COMMENT 'first, last (both)',
  `email` varchar(100) DEFAULT NULL,
  `active` tinyint(1) DEFAULT 1,
  `joined` datetime DEFAULT NULL,
  `mood` enum('happy','so, so') DEFAULT NULL,
  `big` bigint(20) unsigned DEFAULT NULL,
  `flag` bit(1) DEFAULT NULL,
  `doc` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL CHECK (json_valid(`doc`)),
  PRIMARY KEY (`id`),
  UNIQUE KEY `email` (`email`)
) ENGINE=InnoDB AUTO_INCREMENT=4 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `customers`
--

LOCK TABLES `customers` WRITE;
/*!40000 ALTER TABLE `customers` DISABLE KEYS */;
INSERT INTO `customers` VALUES
(1,'Asha O\'Neil','a@x.in',1,'2026-01-02 03:04:05','happy',9007199254740993,'','{\"a\": \"x;y\"}'),
(2,'Tab	here\nnew line \\ slash',NULL,0,NULL,'so, so',5,'\0',NULL),
(3,'à¤¨à¥€à¤²à¤¾ â‚¹ ðŸ˜€','\\N',NULL,'1999-12-31 00:00:00',NULL,NULL,NULL,'[]');
/*!40000 ALTER TABLE `customers` ENABLE KEYS */;
UNLOCK TABLES;
/*!50003 SET @saved_cs_client      = @@character_set_client */ ;
/*!50003 SET @saved_cs_results     = @@character_set_results */ ;
/*!50003 SET @saved_col_connection = @@collation_connection */ ;
/*!50003 SET character_set_client  = utf8mb4 */ ;
/*!50003 SET character_set_results = utf8mb4 */ ;
/*!50003 SET collation_connection  = utf8mb4_general_ci */ ;
/*!50003 SET @saved_sql_mode       = @@sql_mode */ ;
/*!50003 SET sql_mode              = 'STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION' */ ;
DELIMITER ;;
/*!50003 CREATE*/ /*!50017 DEFINER=`root`@`localhost`*/ /*!50003 TRIGGER tr AFTER INSERT ON customers FOR EACH ROW BEGIN IF NEW.id < 0 THEN INSERT INTO `lines` VALUES (1,1,'x',1,1,'z'); END IF; END */;;
DELIMITER ;
/*!50003 SET sql_mode              = @saved_sql_mode */ ;
/*!50003 SET character_set_client  = @saved_cs_client */ ;
/*!50003 SET character_set_results = @saved_cs_results */ ;
/*!50003 SET collation_connection  = @saved_col_connection */ ;

--
-- Table structure for table `lines`
--

DROP TABLE IF EXISTS `lines`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8mb4 */;
CREATE TABLE `lines` (
  `order_id` bigint(20) NOT NULL,
  `line` int(11) NOT NULL,
  `sku` char(6) DEFAULT NULL,
  `qty` smallint(6) DEFAULT NULL,
  `price` double DEFAULT NULL,
  `key` varchar(5) DEFAULT 'a,b)',
  PRIMARY KEY (`order_id`,`line`),
  FULLTEXT KEY `ft` (`sku`),
  CONSTRAINT `lines_ibfk_1` FOREIGN KEY (`order_id`) REFERENCES `order` (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `lines`
--

LOCK TABLES `lines` WRITE;
/*!40000 ALTER TABLE `lines` DISABLE KEYS */;
INSERT INTO `lines` VALUES
(1,40,'SKU004',5,13.333333333,'k'),
(1,80,'SKU008',3,26.666666666,'k'),
(2,1,'SKU001',1,0.333333333,'k'),
(2,41,'SKU005',6,13.666666666,'k'),
(2,81,'SKU000',4,27,'k'),
(3,2,'SKU002',2,0.666666666,'k'),
(3,42,'SKU006',0,14,'k'),
(3,82,'SKU001',5,27.333333333,'k'),
(4,3,'SKU003',3,1,'k'),
(4,43,'SKU007',1,14.333333333,'k'),
(4,83,'SKU002',6,27.666666666,'k'),
(5,4,'SKU004',4,1.333333333,'k'),
(5,44,'SKU008',2,14.666666666,'k'),
(5,84,'SKU003',0,28,'k'),
(6,5,'SKU005',5,1.666666666,'k'),
(6,45,'SKU000',3,15,'k'),
(6,85,'SKU004',1,28.333333333,'k'),
(7,6,'SKU006',6,2,'k'),
(7,46,'SKU001',4,15.333333333,'k'),
(7,86,'SKU005',2,28.666666666,'k'),
(8,7,'SKU007',0,2.333333333,'k'),
(8,47,'SKU002',5,15.666666666,'k'),
(8,87,'SKU006',3,29,'k'),
(9,8,'SKU008',1,2.666666666,'k'),
(9,48,'SKU003',6,16,'k'),
(9,88,'SKU007',4,29.333333333,'k'),
(10,9,'SKU000',2,3,'k'),
(10,49,'SKU004',0,16.333333333,'k'),
(10,89,'SKU008',5,29.666666666,'k'),
(11,10,'SKU001',3,3.333333333,'k'),
(11,50,'SKU005',1,16.666666666,'k'),
(11,90,'SKU000',6,30,'k'),
(12,11,'SKU002',4,3.666666666,'k'),
(12,51,'SKU006',2,17,'k'),
(13,12,'SKU003',5,4,'k'),
(13,52,'SKU007',3,17.333333333,'k'),
(14,13,'SKU004',6,4.333333333,'k'),
(14,53,'SKU008',4,17.666666666,'k'),
(15,14,'SKU005',0,4.666666666,'k'),
(15,54,'SKU000',5,18,'k'),
(16,15,'SKU006',1,5,'k'),
(16,55,'SKU001',6,18.333333333,'k'),
(17,16,'SKU007',2,5.333333333,'k'),
(17,56,'SKU002',0,18.666666666,'k'),
(18,17,'SKU008',3,5.666666666,'k'),
(18,57,'SKU003',1,19,'k'),
(19,18,'SKU000',4,6,'k'),
(19,58,'SKU004',2,19.333333333,'k'),
(20,19,'SKU001',5,6.333333333,'k'),
(20,59,'SKU005',3,19.666666666,'k'),
(21,20,'SKU002',6,6.666666666,'k'),
(21,60,'SKU006',4,20,'k'),
(22,21,'SKU003',0,7,'k'),
(22,61,'SKU007',5,20.333333333,'k'),
(23,22,'SKU004',1,7.333333333,'k'),
(23,62,'SKU008',6,20.666666666,'k'),
(24,23,'SKU005',2,7.666666666,'k'),
(24,63,'SKU000',0,21,'k'),
(25,24,'SKU006',3,8,'k'),
(25,64,'SKU001',1,21.333333333,'k'),
(26,25,'SKU007',4,8.333333333,'k'),
(26,65,'SKU002',2,21.666666666,'k'),
(27,26,'SKU008',5,8.666666666,'k'),
(27,66,'SKU003',3,22,'k'),
(28,27,'SKU000',6,9,'k'),
(28,67,'SKU004',4,22.333333333,'k'),
(29,28,'SKU001',0,9.333333333,'k'),
(29,68,'SKU005',5,22.666666666,'k'),
(30,29,'SKU002',1,9.666666666,'k'),
(30,69,'SKU006',6,23,'k'),
(31,30,'SKU003',2,10,'k'),
(31,70,'SKU007',0,23.333333333,'k'),
(32,31,'SKU004',3,10.333333333,'k'),
(32,71,'SKU008',1,23.666666666,'k'),
(33,32,'SKU005',4,10.666666666,'k'),
(33,72,'SKU000',2,24,'k'),
(34,33,'SKU006',5,11,'k'),
(34,73,'SKU001',3,24.333333333,'k'),
(35,34,'SKU007',6,11.333333333,'k'),
(35,74,'SKU002',4,24.666666666,'k'),
(36,35,'SKU008',0,11.666666666,'k'),
(36,75,'SKU003',5,25,'k'),
(37,36,'SKU000',1,12,'k'),
(37,76,'SKU004',6,25.333333333,'k'),
(38,37,'SKU001',2,12.333333333,'k'),
(38,77,'SKU005',0,25.666666666,'k'),
(39,38,'SKU002',3,12.666666666,'k'),
(39,78,'SKU006',1,26,'k'),
(40,39,'SKU003',4,13,'k'),
(40,79,'SKU007',2,26.333333333,'k');
/*!40000 ALTER TABLE `lines` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `order`
--

DROP TABLE IF EXISTS `order`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8mb4 */;
CREATE TABLE `order` (
  `id` bigint(20) NOT NULL AUTO_INCREMENT,
  `customer_id` int(11) DEFAULT NULL,
  `total` decimal(10,2) DEFAULT NULL,
  `placed` date DEFAULT NULL,
  `note` text DEFAULT NULL,
  `pic` blob DEFAULT NULL,
  `vat` decimal(10,2) GENERATED ALWAYS AS (`total` * 0.18) STORED,
  PRIMARY KEY (`id`),
  KEY `placed` (`placed`),
  KEY `by_customer` (`customer_id`,`placed`),
  CONSTRAINT `fk` FOREIGN KEY (`customer_id`) REFERENCES `customers` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB AUTO_INCREMENT=64 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `order`
--

LOCK TABLES `order` WRITE;
/*!40000 ALTER TABLE `order` DISABLE KEYS */;
INSERT INTO `order` VALUES
(1,2,7.35,'2026-01-02','',NULL,1.32),
(2,3,14.70,'2026-01-03','say \"hi\"; -- not a comment',NULL,2.65),
(3,1,22.05,'2026-01-04','/* nor this */ (',NULL,3.97),
(4,2,29.40,'2026-01-05',NULL,NULL,5.29),
(5,3,36.75,'2026-01-06','','\0ÿ',6.62),
(6,1,44.10,'2026-01-07','say \"hi\"; -- not a comment',NULL,7.94),
(7,2,51.45,'2026-01-08','/* nor this */ (',NULL,9.26),
(8,3,58.80,'2026-01-09',NULL,NULL,10.58),
(9,1,66.15,'2026-01-10','',NULL,11.91),
(10,2,73.50,'2026-01-11','say \"hi\"; -- not a comment','\0ÿ',13.23),
(11,3,80.85,'2026-01-12','/* nor this */ (',NULL,14.55),
(12,1,88.20,'2026-01-13',NULL,NULL,15.88),
(13,2,95.55,'2026-01-14','',NULL,17.20),
(14,3,102.90,'2026-01-15','say \"hi\"; -- not a comment',NULL,18.52),
(15,1,110.25,'2026-01-16','/* nor this */ (','\0ÿ',19.85),
(16,2,117.60,'2026-01-17',NULL,NULL,21.17),
(17,3,124.95,'2026-01-18','',NULL,22.49),
(18,1,132.30,'2026-01-19','say \"hi\"; -- not a comment',NULL,23.81),
(19,2,139.65,'2026-01-20','/* nor this */ (',NULL,25.14),
(20,3,147.00,'2026-01-21',NULL,'\0ÿ',26.46),
(21,1,154.35,'2026-01-22','',NULL,27.78),
(22,2,161.70,'2026-01-23','say \"hi\"; -- not a comment',NULL,29.11),
(23,3,169.05,'2026-01-24','/* nor this */ (',NULL,30.43),
(24,1,176.40,'2026-01-25',NULL,NULL,31.75),
(25,2,183.75,'2026-01-26','','\0ÿ',33.08),
(26,3,191.10,'2026-01-27','say \"hi\"; -- not a comment',NULL,34.40),
(27,1,198.45,'2026-01-28','/* nor this */ (',NULL,35.72),
(28,2,205.80,'2026-01-29',NULL,NULL,37.04),
(29,3,213.15,'2026-01-30','',NULL,38.37),
(30,1,220.50,'2026-01-31','say \"hi\"; -- not a comment','\0ÿ',39.69),
(31,2,227.85,'2026-02-01','/* nor this */ (',NULL,41.01),
(32,3,235.20,'2026-02-02',NULL,NULL,42.34),
(33,1,242.55,'2026-02-03','',NULL,43.66),
(34,2,249.90,'2026-02-04','say \"hi\"; -- not a comment',NULL,44.98),
(35,3,257.25,'2026-02-05','/* nor this */ (','\0ÿ',46.31),
(36,1,264.60,'2026-02-06',NULL,NULL,47.63),
(37,2,271.95,'2026-02-07','',NULL,48.95),
(38,3,279.30,'2026-02-08','say \"hi\"; -- not a comment',NULL,50.27),
(39,1,286.65,'2026-02-09','/* nor this */ (',NULL,51.60),
(40,2,294.00,'2026-02-10',NULL,'\0ÿ',52.92);
/*!40000 ALTER TABLE `order` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Temporary table structure for view `v`
--

DROP TABLE IF EXISTS `v`;
/*!50001 DROP VIEW IF EXISTS `v`*/;
SET @saved_cs_client     = @@character_set_client;
SET character_set_client = utf8mb4;
/*!50001 CREATE VIEW `v` AS SELECT
 1 AS `id` */;
SET character_set_client = @saved_cs_client;

--
-- Dumping routines for database 'shop'
--
/*!50003 SET @saved_sql_mode       = @@sql_mode */ ;
/*!50003 SET sql_mode              = 'STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION' */ ;
/*!50003 DROP FUNCTION IF EXISTS `f` */;
/*!50003 SET @saved_cs_client      = @@character_set_client */ ;
/*!50003 SET @saved_cs_results     = @@character_set_results */ ;
/*!50003 SET @saved_col_connection = @@collation_connection */ ;
/*!50003 SET character_set_client  = utf8mb4 */ ;
/*!50003 SET character_set_results = utf8mb4 */ ;
/*!50003 SET collation_connection  = utf8mb4_general_ci */ ;
DELIMITER ;;
CREATE DEFINER=`root`@`localhost` FUNCTION `f`(x INT) RETURNS int(11)
    DETERMINISTIC
BEGIN RETURN x + 1; END ;;
DELIMITER ;
/*!50003 SET sql_mode              = @saved_sql_mode */ ;
/*!50003 SET character_set_client  = @saved_cs_client */ ;
/*!50003 SET character_set_results = @saved_cs_results */ ;
/*!50003 SET collation_connection  = @saved_col_connection */ ;

--
-- Final view structure for view `v`
--

/*!50001 DROP VIEW IF EXISTS `v`*/;
/*!50001 SET @saved_cs_client          = @@character_set_client */;
/*!50001 SET @saved_cs_results         = @@character_set_results */;
/*!50001 SET @saved_col_connection     = @@collation_connection */;
/*!50001 SET character_set_client      = utf8mb4 */;
/*!50001 SET character_set_results     = utf8mb4 */;
/*!50001 SET collation_connection      = utf8mb4_general_ci */;
/*!50001 CREATE ALGORITHM=UNDEFINED */
/*!50013 DEFINER=`root`@`localhost` SQL SECURITY DEFINER */
/*!50001 VIEW `v` AS select `customers`.`id` AS `id` from `customers` */;
/*!50001 SET character_set_client      = @saved_cs_client */;
/*!50001 SET character_set_results     = @saved_cs_results */;
/*!50001 SET collation_connection      = @saved_col_connection */;
/*!40103 SET TIME_ZONE=@OLD_TIME_ZONE */;

/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;
/*!40014 SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS */;
/*!40014 SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS */;
/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;
/*!40101 SET CHARACTER_SET_RESULTS=@OLD_CHARACTER_SET_RESULTS */;
/*!40101 SET COLLATION_CONNECTION=@OLD_COLLATION_CONNECTION */;
/*!40111 SET SQL_NOTES=@OLD_SQL_NOTES */;

-- Dump completed on 2026-12-26 22:45:34
